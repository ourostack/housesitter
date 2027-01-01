import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { assertInventory, createPlan, reference, selectJob, verifyRecordings as verifyNativeRecordings, gestureSignature } from '../scripts/native-plan.mjs';
import { affectsApp } from '../scripts/app-ci.mjs';
const pythonCommand = process.platform === 'win32' ? 'python' : 'python3';
// These synthetic inputs exercise accounting, never native execution or performance.
const verifyRecordings = verifyNativeRecordings;
const ownerContext = { GITHUB_REPOSITORY: 'ourostack/housesitter', GITHUB_RUN_ID: '1', GITHUB_RUN_ATTEMPT: '1',
  GITHUB_JOB: 'native', GITHUB_SHA: 'a'.repeat(40) };
const ownedLedger = (uid, sdkJob = 'native') => ({ context: { ...ownerContext, GITHUB_JOB: sdkJob }, name: 'sdk-simulator',
  created: [{ udid: uid, device: 'actual-device-type', runtime: 'actual-runtime' }],
  shutdown: [{ udid: uid, before: { udid: uid, state: 'Booted' }, after: { udid: uid.toUpperCase(), state: 'Shutdown' } }], errors: [] });
function ledgerEnvelope(ledger) {
  const textContent = JSON.stringify(ledger);
  return { path: `${ledger.name}.owned.json`, root: 0, textContent, ledger, bytes: Buffer.byteLength(textContent),
    sha256: createHash('sha256').update(textContent).digest('hex'), diagnostics: [] };
}
function refreshMetadata(metadata) {
  metadata.textContent = JSON.stringify(metadata.jsonContent);
  metadata.bytes = Buffer.byteLength(metadata.textContent);
  metadata.sha256 = createHash('sha256').update(metadata.textContent).digest('hex');
}
function sdkMetadata(cases, uid, bundle = 'recording.xcresult') {
  const metadata = [{ path: 'native-metadata\\tests.json', jsonContent: { devices: [{ deviceId: uid, deviceName: 'sdk-simulator' }], testNodes: cases.map(({ method, result }) =>
    ({ nodeType: 'Test Case', nodeIdentifier: method, result: { passed: 'Passed', failed: 'Failed', skipped: 'Skipped' }[result],
      durationInSeconds: cases.find((actual) => actual.method === method).seconds })) } },
  ...cases.map((actual, index) => {
    actual.attachments = actual.attachments.map((attachment, number) => ({ ...attachment,
      uuid: attachment.uuid ?? `ffffffff-0000-4000-8000-${(index * 1000 + number).toString(16).padStart(12, '0')}` }));
    if (!actual.activities.length && !actual.contexts.length && actual.attachments.length) {
      actual.activities = ['Recorded native attachments'];
    }
    const titles = [...actual.contexts.map((value) => `HOUSESITTER_NATIVE_CONTEXT ${JSON.stringify(value)}`), ...actual.activities];
    return { path: `native-metadata\\activities\\${index}.json`,
      jsonContent: { testIdentifier: actual.method, testRuns: [{ device: { deviceId: uid, deviceName: 'sdk-simulator' },
        activities: titles.map((title, position) => ({ title, ...(position === 0 ? { attachments: actual.attachments.map(
          ({ name, type, uuid }) => ({ name, uniformTypeIdentifier: type, uuid })) } : {}) })) }] } };
  })];
  metadata.push({
    path: 'native-metadata\\index.json', jsonContent: { bundle: `/Users/runner/work/_temp/${uid}/${bundle}`,
      metadata: `/Users/runner/work/_temp/${uid}/native-metadata/index.json`,
      cases: cases.map(({ method }, index) => ({ identifier: method, file: `activities/${index}.json` })) },
  });
  return metadata.map((metadata) => {
    const textContent = JSON.stringify(metadata.jsonContent);
    return { ...metadata, root: 0, textContent, bytes: Buffer.byteLength(textContent),
      sha256: createHash('sha256').update(textContent).digest('hex') };
  });
}
const fixtureEpoch = Date.parse('2027-01-01T00:00:00Z') / 1000;
function rawLog(path, textContent) {
  return { path, root: 0, textContent, bytes: Buffer.byteLength(textContent),
    sha256: createHash('sha256').update(textContent).digest('hex') };
}
function fixtureLog(uid, sdkJob = 'phone', started = fixtureEpoch + 30, completed = fixtureEpoch + 530) {
  const shared = { context: { ...ownerContext, GITHUB_JOB: sdkJob }, udid: uid, pid: 1234, started_at: started };
  return rawLog('page-sample.log', `Native fixture started: ${JSON.stringify({ ...shared, deadline: started + 1800 })}\n` +
    `Native fixture: ${JSON.stringify({ ...shared, completed_at: completed, status: 'stopped',
      metadata: `/Users/runner/work/_temp/${uid}/native-metadata/index.json`, reason: 'native tests exported' })}\n`);
}

// Deliberately synthetic verifier inputs, never presented as native execution or footage.
function recordings() {
  return createPlan().jobs.map((job, jobIndex) => {
    const sdkJob = ['duo', 'fold'].includes(job.family) ? 'duo-tour' : job.family === 'feel' ? 'phone' : 'native';
    const uid = `00000000-0000-4000-8000-${(jobIndex + 1).toString(16).padStart(12, '0')}`;
    const artifacts = [];
    const cases = job.expected.map((expected) => {
      const attachments = expected.attachments;
      const occurrences = new Map();
      for (const attachment of attachments) {
        const shot = expected.shots.find((shot) => shot.label === attachment.name || shot.name === `${attachment.name}.png`);
        const stem = attachment.name.replace(/\.(json|txt)$/, '');
        const check = stem.replace(/^ouro-feel-/, '').replaceAll('-', ' ');
        const occurrence = occurrences.get(attachment.name) ?? 0;
        occurrences.set(attachment.name, occurrence + 1);
        artifacts.push({
          name: attachment.type === 'public.png' ? `${attachment.name}.png` : attachment.name,
          method: expected.method, bytes: 10, ...(shot ? { width: shot.width, height: shot.height } : {}),
          group: `${expected.method}:${stem}:${occurrence}`,
          ...(attachment.name.endsWith('.json') ? { jsonContent: { check, passed: true, summary: 'synthetic verifier fixture' } } : {}),
          ...(attachment.name.endsWith('.txt') ? { textContent: `PASS ${check}: synthetic verifier fixture` } : {}),
        });
      }
      if (['fold', 'duo'].includes(job.family)) {
        artifacts.push(...expected.shots.map((shot) => ({ ...shot, method: expected.method, bytes: 10 })));
      }
      if (/^(Feel|Duo)Tests\//.test(expected.method)) artifacts.push({
        name: 'housesitter-native-context.json', method: expected.method, bytes: 10,
        context: { job: job.id, method: expected.method, scenario: job.scenario },
        jsonContent: { job: job.id, method: expected.method, scenario: job.scenario },
      });
      return { method: expected.method, result: expected.result, seconds: 1,
        sdkRun: { device: { deviceId: uid } },
        contexts: /^(Feel|Duo)Tests\//.test(expected.method) ? [{ job: job.id, method: expected.method, scenario: job.scenario }] : [],
        activities: [...job.scenes, ...job.checks.find(({ method }) => method === expected.method).titles,
          ...job.gestures.find(({ method }) => method === expected.method).signatures],
        attachments,
      };
    });
    if (job.movie) artifacts.push({
      name: job.movie.name, movie: true, bytes: 100, seconds: 12.9, samples: 387, mediaBytes: 90,
      videoTracks: [{ id: 1, codec: 'avc1', samples: 387, width: 1206, height: 2622 }],
      decode: { decoder: 'AVFoundation', status: 'completed', sha256: 'a'.repeat(64), seconds: 12.9,
        adapterSha256: createHash('sha256').update(readFileSync(new URL('../scripts/native-movie.swift', import.meta.url))).digest('hex'),
        tracks: [{ id: 1, frames: 387, width: 1206, height: 2622, distinctFrames: 387 }] },
    });
    artifacts.forEach((artifact, index) => {
      artifact.root = 0;
      artifact.path = `${index}-${artifact.name}`;
      artifact.sha256 = 'a'.repeat(64);
      if (artifact.name.endsWith('.png')) artifact.validation = 'png-decoded';
      if (artifact.name.endsWith('.mp4')) artifact.validation = 'mp4-decoded';
      if (artifact.name.endsWith('.json')) {
        artifact.textContent = JSON.stringify(artifact.jsonContent);
        artifact.validation = 'json-parsed';
      }
      if (artifact.name.endsWith('.txt')) artifact.validation = 'text-decoded';
      if (/\.(json|txt)$/.test(artifact.name)) {
        artifact.bytes = Buffer.byteLength(artifact.textContent);
        artifact.sha256 = createHash('sha256').update(artifact.textContent).digest('hex');
      }
    });
    return { job: job.id, seconds: 550, producers: job.producer, shutdown: 'verified-owned',
      run: { id: 1, run_attempt: 1, head_sha: ownerContext.GITHUB_SHA, repository: { full_name: ownerContext.GITHUB_REPOSITORY } },
      nativeJob: { id: jobIndex + 100, run_id: 1, run_attempt: 1, head_sha: ownerContext.GITHUB_SHA,
        name: `Native (${job.id})${job.family === 'feel' ? ` / ${job.id} on iPhone Duo` :
          ['duo', 'fold'].includes(job.family) ? ` / ${job.id} on an iPhone Duo, folded (xcode-27, Xcode 27.1)` : ''}`,
        status: 'completed', conclusion: 'success', started_at: '2027-01-01T00:00:00Z', completed_at: '2027-01-01T00:09:10Z' },
      ownedLedgers: [ledgerEnvelope(ownedLedger(uid, sdkJob))],
      attempts: [{ job: job.id, cases, artifacts, sdkMetadata: sdkMetadata(cases, uid),
        rawLogs: job.family === 'feel' ? [fixtureLog(uid)] : job.movie ? [rawLog('movie.log', `Native movie: ${JSON.stringify({
          context: { ...ownerContext }, udid: uid, status: 'recorded', name: job.movie.name, sha256: 'a'.repeat(64),
          scenario: { fixture: 'midnight-every-mac-well', hour: '0' }, started_at: fixtureEpoch + 500,
          completed_at: fixtureEpoch + 512.9 })}\n`)] : [] }],
    };
  });
}
const reject = (mutate, pattern) => {
  const proof = recordings();
  mutate(proof);
  assert.throws(() => verifyRecordings(proof), pattern);
};
function textArtifact(name, method, textContent = '{"extra":true}') {
  return { name, method, textContent, root: 0, path: `extra-${name}`,
    bytes: Buffer.byteLength(textContent), sha256: createHash('sha256').update(textContent).digest('hex'),
    validation: name.endsWith('.json') ? 'json-parsed' : 'text-decoded',
    ...(name.endsWith('.json') ? { jsonContent: JSON.parse(textContent) } : {}),
  };
}

test('original pinches, targets, directions, geometry and gesture order cannot be replaced by scalar counts', () => {
  const pinch = reference.cases.flatMap(({ gestures }) => gestures).find((title) => title.startsWith('Pinch'));
  assert.ok(pinch, 'the original screen pinch must be measured and required');
  assert.equal(gestureSignature(pinch), pinch);
  assert.notEqual(gestureSignature('Swipe left "Screen"'), gestureSignature('Swipe right "Screen"'));
  assert.notEqual(gestureSignature('Tap "Studio" Button'), gestureSignature('Tap "Wrong screen" Button'));
  reject((proof) => {
    for (const recording of proof) for (const actual of recording.attempts[0].cases) {
      actual.activities = actual.activities.map((title) => title.startsWith('Swipe') ? 'Swipe right "Wrong screen"' : title);
    }
  }, /ordered scenario gestures/);
  reject((proof) => {
    const actual = proof.flatMap(({ attempts }) => attempts[0].cases).find(({ activities }) => activities.includes(pinch));
    actual.activities.splice(actual.activities.indexOf(pinch), 1);
  }, /ordered scenario gestures/);
  reject((proof) => {
    const actual = proof.flatMap(({ attempts }) => attempts[0].cases).find(({ activities }) => activities.includes(pinch));
    actual.activities[actual.activities.indexOf(pinch)] = pinch.replace('scale 0.3', 'scale 0.4');
  }, /ordered scenario gestures/);
  reject((proof) => {
    const actual = proof.flatMap(({ attempts }) => attempts[0].cases).find(({ activities }) => activities.some((title) => title.startsWith('Tap ')));
    actual.activities[actual.activities.findIndex((title) => title.startsWith('Tap '))] = 'Tap "Wrong screen" Button';
  }, /ordered scenario gestures/);
  reject((proof) => {
    const actual = proof.flatMap(({ attempts }) => attempts[0].cases).find(({ activities }) => new Set(activities.map(gestureSignature).filter(Boolean)).size >= 2);
    const positions = actual.activities.map((title, index) => gestureSignature(title) ? index : -1).filter((index) => index >= 0);
    const other = positions.find((index) => actual.activities[index] !== actual.activities[positions[0]]);
    [actual.activities[positions[0]], actual.activities[other]] = [actual.activities[other], actual.activities[positions[0]]];
  }, /ordered scenario gestures/);
});

test('only the known producer clock portions can vary between complete native repetitions', () => {
  const proof = recordings();
  let clocks = 0;
  for (const recording of proof) for (const actual of recording.attempts[0].cases) {
    actual.activities = actual.activities.map((title) => {
      if (title.includes('<sample-clock>')) clocks += 1;
      return title.replaceAll('<sample-clock>', '12:35PM');
    });
  }
  for (const recording of proof) {
    const attempt = recording.attempts[0];
    attempt.sdkMetadata = sdkMetadata(attempt.cases, attempt.cases[0].sdkRun.device.deviceId);
  }
  assert.ok(clocks > 0);
  assert.equal(verifyRecordings(proof).jobs, 27);
  for (const recording of proof) for (const actual of recording.attempts[0].cases) {
    actual.activities = actual.activities.map((title) => title.replaceAll('12:35PM', '12:36PM'));
  }
  for (const recording of proof) {
    const attempt = recording.attempts[0];
    attempt.sdkMetadata = sdkMetadata(attempt.cases, attempt.cases[0].sdkRun.device.deviceId);
  }
  assert.equal(verifyRecordings(proof).jobs, 27);
  assert.notEqual(gestureSignature('Tap "Clock at 12:35PM" Button'), gestureSignature('Tap "Clock at 12:36PM" Button'));
  reject((proof) => {
    const actual = proof.flatMap(({ attempts }) => attempts[0].cases).find(({ activities }) => activities.some((title) => title.includes('Build agent needs your OK before')));
    actual.activities = actual.activities.map((title) => title.replace('Build agent needs your OK before', 'Wrong agent needs your OK before'));
  }, /ordered scenario gestures/);
});

test('structural movie metadata, stale decode proofs and static frame cards cannot pass the full gate', () => {
  reject((proof) => { proof[0].attempts[0].artifacts.find(({ movie }) => movie).validation = 'mp4-structured'; }, /verified hosted AVFoundation decode/);
  reject((proof) => { delete proof[0].attempts[0].artifacts.find(({ movie }) => movie).decode; }, /trusted complete native movie decode/);
  reject((proof) => { proof[0].attempts[0].artifacts.find(({ movie }) => movie).decode.sha256 = 'b'.repeat(64); }, /trusted complete native movie decode/);
  reject((proof) => { proof[0].attempts[0].artifacts.find(({ movie }) => movie).decode.tracks[0].distinctFrames = 1; }, /trusted complete native movie decode/);
});

test('the production gate cannot claim complete legacy evidence before the original native export is provided', () => {
  assert.equal(verifyRecordings(recordings()).legacyComplete, true);
  const original = reference.cases.find(({ family }) => family === 'fold');
  const proof = recordings();
  const before = original.attachmentEvidence;
  try {
    original.attachmentEvidence = 'legacy-named-png-and-log';
    assert.throws(() => verifyNativeRecordings(proof), /complete original Duo\/fold native attachment exports/);
  } finally { original.attachmentEvidence = before; }
});

test('available original Duo SDK attachments are required without replacing the approved middle-tap gestures', () => {
  const duo = reference.cases.filter(({ family }) => family === 'duo');
  assert.equal(duo.length, 8);
  assert.ok(duo.every(({ sdkOriginal, attachmentEvidence }) => sdkOriginal.result === 'passed' &&
    attachmentEvidence === 'sdk-and-exported-png'));
  const chat = duo.find(({ method }) => method === 'DuoTests/testTheChatOnTheOpenPhone()');
  assert.ok(chat.sdkOriginal.gestures.includes('Tap "Ask Housesitter" Button'));
  assert.ok(chat.gestures.some((title) => title.startsWith('Tap Window')));
  const result = verifyRecordings(recordings());
  assert.equal(result.originalRecords, 65);
  assert.equal(result.legacyComplete, true);
  assert.equal(createPlan().jobs.filter(({ family }) => family === 'duo').flatMap(({ expected }) => expected)
    .flatMap(({ attachments }) => attachments).length, 2);
  reject((proof) => {
    const attempt = proof.find(({ job, attempts }) => selectJob(job).family === 'duo' && attempts[0].cases.some(({ method }) =>
      method === 'DuoTests/testTheMacBesideTheHouseMovesOnToTheNext()')).attempts[0];
    attempt.artifacts = attempt.artifacts.filter(({ name }) => name !== 'ouro-feel-one-picture-moves-on-to-the-next.json');
  }, /duplicate\/missing\/inconsistent Feel capture|exported attachments/);
  reject((proof) => {
    const actual = proof.filter(({ job }) => selectJob(job).family === 'duo').flatMap(({ attempts }) => attempts[0].cases).find(({ method }) =>
      method === 'DuoTests/testTheMacBesideTheHouseMovesOnToTheNext()');
    actual.attachments = [];
  }, /exported attachments|attachment records/);
  for (const record of duo) for (const artifact of record.sdkOriginal.exports) {
    assert.equal(createHash('sha256').update(artifact.textContent).digest('hex'), artifact.sha256);
    assert.equal(Buffer.byteLength(artifact.textContent), artifact.bytes);
  }
});

test('all actual fold capture obligations partition exactly and every native job needs its raw UID ledger', () => {
  const jobs = createPlan().jobs;
  assert.equal(jobs.filter(({ family }) => family === 'fold').flatMap(({ expected }) => expected)
    .flatMap(({ attachments }) => attachments).length, 488);
  for (const posture of ['open', 'half open']) for (const hour of ['13', '22']) {
    const selected = jobs.filter((job) => job.family === 'fold' && job.scenario.posture === posture && job.scenario.hour === hour);
    assert.equal(selected.flatMap(({ expected }) => expected).flatMap(({ attachments }) => attachments).length, 122);
  }
  reject((proof) => {
    proof.find(({ job }) => job === 'fold-open-13-house').attempts[0].artifacts.splice(0, 1);
  }, /Feel capture|exported attachments/);
  const proof = recordings();
  for (const recording of proof) {
    const ledgers = recording.ownedLedgers;
    recording.ownedLedgers = [];
    assert.throws(() => verifyRecordings(proof), /owned shutdown/);
    recording.ownedLedgers = ledgers;
  }
});

test('shutdown markers, foreign context/UIDs, failed observations and physical UID reuse cannot pass', () => {
  reject((proof) => { delete proof[0].ownedLedgers; }, /markers are not evidence/);
  for (const mutate of [
    (ledger) => { ledger.context.GITHUB_RUN_ID = '2'; },
    (ledger) => { ledger.created = []; },
    (ledger) => { ledger.created[0].runtime = ''; },
    (ledger) => { ledger.shutdown = []; },
    (ledger) => { ledger.shutdown[0].after.state = 'Booted'; },
    (ledger) => { ledger.shutdown[0].before.udid = '11111111-1111-4111-8111-111111111111'; },
    (ledger) => { ledger.shutdown[0].udid = '11111111-1111-4111-8111-111111111111'; },
    (ledger) => { ledger.errors.push('SDK stop failed'); },
  ]) reject((proof) => {
    const ledger = proof[0].ownedLedgers[0].ledger;
    mutate(ledger);
    proof[0].ownedLedgers = [ledgerEnvelope(ledger)];
  }, /owned shutdown/);
  reject((proof) => { proof[0].ownedLedgers[0].ledger.shutdown = []; }, /raw ledger\/formatter/);
  reject((proof) => { proof[0].nativeJob.head_sha = 'b'.repeat(40); }, /REST job identity/);
  reject((proof) => {
    const uid = proof[0].ownedLedgers[0].ledger.created[0].udid;
    proof[1].ownedLedgers = [ledgerEnvelope(ownedLedger(uid))];
    proof[1].attempts[0].cases.forEach((testCase) => { testCase.sdkRun.device.deviceId = uid; });
    proof[1].attempts[0].sdkMetadata = sdkMetadata(proof[1].attempts[0].cases, uid);
  }, /physical UID across different native leaves/);
});

test('retired boot UIDs and repeated verified observations survive full raw multiattempt ledgers', () => {
  const proof = recordings(), recording = proof.find(({ job }) => job === 'duo-chat');
  const finalUID = recording.ownedLedgers[0].ledger.created[0].udid;
  const retiredUID = '11111111-1111-4111-8111-111111111111';
  const first = ownedLedger(retiredUID, 'duo-tour');
  const final = ownedLedger(finalUID, 'duo-tour');
  final.created.unshift(first.created[0]);
  final.shutdown.unshift(first.shutdown[0], structuredClone(first.shutdown[0]));
  recording.ownedLedgers = [ledgerEnvelope(final)];
  recording.attempts.push(structuredClone(recording.attempts[0]));
  recording.attempts[0].cases[0].result = 'failed';
  recording.attempts[0].cases[0].sdkRun.device.deviceId = retiredUID;
  recording.attempts[0].sdkMetadata = sdkMetadata(recording.attempts[0].cases, retiredUID);
  recording.attempts[0].ownedLedgers = [ledgerEnvelope(first)];
  recording.attempts[1].sdkMetadata = sdkMetadata(recording.attempts[1].cases, finalUID, 'retry.xcresult');
  assert.equal(verifyRecordings(proof).jobs, 27);
  final.shutdown[0].after.state = 'Booted';
  recording.ownedLedgers = [ledgerEnvelope(final)];
  assert.throws(() => verifyRecordings(proof), /did not observe Shutdown/);
});

test('raw SDK devices, context and REST timestamps must independently agree with ledger evidence', () => {
  reject((proof) => { proof[0].ownedLedgers = null; }, /malformed raw leaf ledgers/);
  reject((proof) => { proof[0].ownedLedgers[0].path = '..\\sdk-simulator.owned.json'; }, /relative physical/);
  reject((proof) => { proof[0].ownedLedgers[0].sha256 = 'b'.repeat(64); }, /bytes\/digest/);
  reject((proof) => { proof[0].attempts[0].sdkMetadata[0].jsonContent.devices[0].deviceId = '11111111-1111-4111-8111-111111111111'; }, /raw SDK metadata content\/digest/);
  reject((proof) => {
    const attempt = proof[0].attempts[0], uid = '11111111-1111-4111-8111-111111111111';
    attempt.cases.forEach((actual) => { actual.sdkRun.device.deviceId = uid; });
    attempt.sdkMetadata = sdkMetadata(attempt.cases, uid);
  }, /current\/final UID/);
  reject((proof) => { proof[0].nativeJob.completed_at = '2027-01-01T00:09:11Z'; }, /whole-job duration/);
  reject((proof) => { proof[0].run.run_attempt = 2; proof[0].nativeJob.run_attempt = 2; }, /foreign GITHUB_RUN_ATTEMPT/);
  reject((proof) => {
    const metadata = proof[0].attempts[0].sdkMetadata;
    metadata.push(structuredClone(metadata[0]));
  }, /duplicate physical raw SDK/);
  reject((proof) => {
    const ledger = proof[0].ownedLedgers[0].ledger;
    const foreignFinal = ownedLedger('11111111-1111-4111-8111-111111111111');
    ledger.created.push(...foreignFinal.created);
    ledger.shutdown.push(...foreignFinal.shutdown);
    proof[0].ownedLedgers = [ledgerEnvelope(ledger)];
  }, /final UID disagrees with final creation/);
  reject((proof) => {
    const attempt = proof[0].attempts[0];
    const jsonContent = { bundle: 'recording.xcresult', cases: attempt.cases.map(({ method }, index) =>
      ({ identifier: method, file: `activities\\${index + 1}.json` })) };
    const textContent = JSON.stringify(jsonContent);
    attempt.sdkMetadata.push({ path: 'native-metadata\\index.json', root: 0, jsonContent, textContent,
      bytes: Buffer.byteLength(textContent), sha256: createHash('sha256').update(textContent).digest('hex') });
  }, /raw SDK index\/activity identities disagree|duplicate raw SDK indexes/);
});

test('correct method/device metadata cannot hide contradictory raw SDK scenarios, actions, checks or attachments', () => {
  for (const change of ['context', 'gesture', 'check', 'attachment']) reject((proof) => {
    const recording = proof.find(({ job }) => job === 'duo-chat');
    const metadata = recording.attempts[0].sdkMetadata.find(({ jsonContent }) => jsonContent.testIdentifier);
    const activities = metadata.jsonContent.testRuns[0].activities;
    if (change === 'context') activities[0].title = `HOUSESITTER_NATIVE_CONTEXT ${JSON.stringify({
      job: 'duo-fold', method: recording.attempts[0].cases[0].method, scenario: { hour: '22' } })}`;
    if (change === 'gesture') activities.find(({ title }) => gestureSignature(title)).title = 'Swipe right "Wrong screen"';
    if (change === 'check') activities.push({ title: 'Ouro Feel: unrecorded wrong check' });
    if (change === 'attachment') activities[0].attachments.push({ name: 'unrecorded.json',
      uuid: '11111111-1111-4111-8111-111111111111', uniformTypeIdentifier: 'public.json' });
    refreshMetadata(metadata);
  }, /raw SDK\/formatted/);
});

test('actual native REST leaf names and SDK child keys bind every leaf including a legitimate Feel requeue', () => {
  reject((proof) => { [proof[0].nativeJob, proof[1].nativeJob] = [proof[1].nativeJob, proof[0].nativeJob]; }, /named native leaf/);
  reject((proof) => {
    const ledger = proof[0].ownedLedgers[0].ledger;
    ledger.context.GITHUB_JOB = 'unrelated_job';
    proof[0].ownedLedgers = [ledgerEnvelope(ledger)];
  }, /actual SDK GITHUB_JOB/);
  reject((proof) => { proof[0].nativeJob.name += ' / Native (app-2)'; }, /named native leaf/);
  const proof = recordings(), recording = proof.find(({ job }) => job === 'feel-clock');
  const first = recording.attempts[0], final = structuredClone(first);
  const oldUID = first.cases[0].sdkRun.device.deviceId, newUID = '11111111-1111-4111-8111-111111111111';
  first.cases[0].result = 'failed';
  first.sdkMetadata = sdkMetadata(first.cases, oldUID);
  first.ownedLedgers = recording.ownedLedgers;
  first.nativeJob = { ...recording.nativeJob, id: recording.nativeJob.id + 1000,
    conclusion: 'failure', completed_at: '2027-01-01T00:01:40Z',
    steps: [{ name: 'The tests gave no result', conclusion: 'success' }] };
  first.rawLogs = [fixtureLog(oldUID, 'phone', fixtureEpoch + 30, fixtureEpoch + 90)];
  final.cases[0].sdkRun.device.deviceId = newUID;
  final.sdkMetadata = sdkMetadata(final.cases, newUID);
  final.ownedLedgers = [ledgerEnvelope(ownedLedger(newUID, 'phone-again'))];
  final.rawLogs = [fixtureLog(newUID, 'phone-again', fixtureEpoch + 130, fixtureEpoch + 530)];
  recording.ownedLedgers = [];
  recording.nativeJob.name = `app / Native (${recording.job}) / ${recording.job} on iPhone Duo, on a fresh runner`;
  recording.nativeJob.started_at = '2027-01-01T00:01:40Z';
  recording.seconds = 450;
  recording.attempts.push(final);
  assert.equal(verifyRecordings(proof).jobs, 27);
  const collected = spawnSync(process.platform === 'win32' ? 'python' : 'python3', ['-B', '-I', '-c', `
import sys,json,runpy,hashlib
from pathlib import Path
from unittest.mock import patch
reader=runpy.run_path('scripts/native-results.py')
record=json.loads(sys.stdin.read())
root=Path('collected')
leaves=[root/'first',root/'second']
for number,attempt in enumerate(record['attempts']):
    for item in attempt['sdkMetadata']:
        for run in item['jsonContent'].get('testRuns',[]):
            for index,activity in enumerate(run['activities']):
                activity['startTime']=1798761650+number*100+index
        item['textContent']=json.dumps(item['jsonContent'])
        item['bytes']=len(item['textContent'].encode())
        item['sha256']=hashlib.sha256(item['textContent'].encode()).hexdigest()
actual_read=reader['read']
def recursive(job,roots):
    return json.loads(json.dumps(record['attempts'][leaves.index(roots[0])]))
with patch.object(Path,'is_dir',return_value=True),patch.object(Path,'glob',return_value=iter([])),patch.object(Path,'rglob',return_value=iter([])),patch.dict(actual_read.__globals__,{
    'sdk_folders':lambda root:[leaf/'native-metadata' for leaf in leaves],
    'read':recursive,'read_owned_ledgers':lambda roots:[],'native_logs':lambda root:[]}):
    result=actual_read(record['job'],[root])
result.update({key:record[key] for key in ('run','nativeJob','seconds','producers')})
reader['verify_owned_recordings']([result],True)
`], { input: JSON.stringify(recording), encoding: 'utf8', timeout: 30000 });
  assert.ifError(collected.error);
  assert.equal(collected.status, 0, collected.stderr);
  recording.nativeJob.name = `Native (${recording.job}) / ${recording.job} on iPhone Duo`;
  assert.throws(() => verifyRecordings(proof), /actual SDK GITHUB_JOB|actual prior no-verdict/);
});

test('a real SDK no-verdict requeue retains earlier passes but the fresh job proves its complete selectors', () => {
  const proof = recordings(), recording = proof.find(({ job }) => job === 'feel-chat-notifications');
  const first = recording.attempts[0], fresh = structuredClone(first);
  const oldUID = first.cases[0].sdkRun.device.deviceId, uid = '11111111-1111-4111-8111-111111111111';
  first.cases[0].result = 'failed';
  first.sdkMetadata = sdkMetadata(first.cases, oldUID);
  first.ownedLedgers = recording.ownedLedgers;
  first.nativeJob = { ...recording.nativeJob, id: recording.nativeJob.id + 1000,
    completed_at: '2027-01-01T00:01:40Z', steps: [{ name: 'The tests gave no result', conclusion: 'success' }] };
  first.rawLogs = [fixtureLog(oldUID, 'phone', fixtureEpoch + 30, fixtureEpoch + 90)];
  fresh.cases.forEach((value) => { value.sdkRun.device.deviceId = uid; });
  fresh.sdkMetadata = sdkMetadata(fresh.cases, uid);
  fresh.ownedLedgers = [ledgerEnvelope(ownedLedger(uid, 'phone-again'))];
  fresh.rawLogs = [fixtureLog(uid, 'phone-again', fixtureEpoch + 130, fixtureEpoch + 530)];
  recording.ownedLedgers = [];
  recording.nativeJob.name = `app / Native (${recording.job}) / ${recording.job} on iPhone Duo, on a fresh runner`;
  recording.nativeJob.started_at = '2027-01-01T00:01:40Z';
  recording.seconds = 450;
  recording.attempts.push(fresh);
  assert.equal(verifyRecordings(proof).jobs, 27);
  const unexpected = { ...structuredClone(first.artifacts.find(({ validation }) => validation === 'json-parsed')),
    path: 'unexpected.json', name: 'unexpected.json', method: null };
  first.artifacts.push(unexpected);
  assert.throws(() => verifyRecordings(proof), /extra unassociated artifact unexpected.json/);
  first.artifacts.pop();
  const pair = first.artifacts.find(({ method, name }) =>
    method === 'FeelTests/testNothingOpensUnasked()' && /^ouro-feel-.*\.json$/.test(name));
  const originalPair = structuredClone(pair);
  pair.jsonContent.summary += ' contradicted';
  refreshMetadata(pair);
  assert.throws(() => verifyRecordings(proof), /inconsistent\/failed Feel JSON\/text content/);
  Object.assign(pair, originalPair);
  first.nativeJob.steps = [];
  assert.throws(() => verifyRecordings(proof), /missing\/extra|prior no-verdict/);
});

test('an empty retained SDK execution cannot bypass unknown attachment rejection', () => {
  const proof = recordings(), recording = proof.find(({ job }) => job === 'duo-chat');
  const actual = recording.attempts[0], empty = structuredClone(actual);
  Object.assign(empty, { cases: [], artifacts: [], rawLogs: [], ownedLedgers: [],
    sdkMetadata: sdkMetadata([], actual.cases[0].sdkRun.device.deviceId) });
  empty.sdkMetadata.forEach((metadata) => {
    metadata.path = `first-recording\\${metadata.path}`;
    if (metadata.jsonContent.bundle) metadata.jsonContent.bundle = '/memory/first.xcresult';
    if (metadata.jsonContent.metadata) metadata.jsonContent.metadata = '/memory/first-recording/native-metadata/index.json';
    refreshMetadata(metadata);
  });
  recording.attempts.unshift(empty);
  assert.equal(verifyRecordings(proof).jobs, 27);
  const textContent = '{"unexpected":true}';
  empty.artifacts.push({ ...rawLog('first-recording\\unexpected.json', textContent),
    name: 'unexpected.json', method: null, jsonContent: JSON.parse(textContent), validation: 'json-parsed' });
  assert.throws(() => verifyRecordings(proof), /extra unassociated artifact unexpected.json/);
});

test('Feel requires real paired fixture exit, actual owner/UID and matching SDK index provenance', () => {
  for (const change of ['missing', 'cancelled', 'failed', 'owner', 'uid', 'pid', 'index', 'nested-index', 'deadline']) reject((proof) => {
    const attempt = proof.find(({ job }) => job === 'feel-clock').attempts[0];
    if (change === 'missing') { attempt.rawLogs = []; return; }
    const lines = attempt.rawLogs[0].textContent.trim().split('\n');
    if (change === 'cancelled') { attempt.rawLogs = [rawLog('page-sample.log', lines[0] + '\n')]; return; }
    const exit = JSON.parse(lines[1].slice('Native fixture: '.length));
    if (change === 'failed') { exit.status = 'failed'; exit.error = 'deadline reached'; }
    if (change === 'owner') exit.context.GITHUB_JOB = 'unrelated_job';
    if (change === 'uid') exit.udid = '11111111-1111-4111-8111-111111111111';
    if (change === 'pid') exit.pid = 0;
    if (change === 'index') exit.metadata = '/Users/runner/work/_temp/another-leaf/native-metadata/index.json';
    if (change === 'nested-index') exit.metadata = exit.metadata.replace('/native-metadata/', '/unrecorded/native-metadata/');
    if (change === 'deadline') exit.completed_at += 1801;
    attempt.rawLogs = [rawLog('page-sample.log', `${lines[0]}\nNative fixture: ${JSON.stringify(exit)}\n`)];
  }, /Native fixture/);
});

test('a complete movie still needs measured motion and raw midnight/same-owned-UID recorder provenance', () => {
  reject((proof) => {
    const movie = proof[0].attempts[0].artifacts.find(({ movie }) => movie);
    movie.samples = movie.videoTracks[0].samples = movie.decode.tracks[0].frames = movie.decode.tracks[0].distinctFrames = 2;
  }, /native movie motion/);
  reject((proof) => {
    proof[0].attempts[0].artifacts.find(({ movie }) => movie).decode.tracks[0].distinctFrames = 300;
  }, /native movie motion/);
  reject((proof) => { proof[0].attempts[0].rawLogs = []; }, /raw recorder context/);
  for (const change of ['uid', 'clock']) reject((proof) => {
    const attempt = proof[0].attempts[0];
    const event = JSON.parse(attempt.rawLogs[0].textContent.slice('Native movie: '.length));
    if (change === 'uid') event.udid = '11111111-1111-4111-8111-111111111111';
    else event.scenario.hour = '13';
    attempt.rawLogs = [rawLog('movie.log', `Native movie: ${JSON.stringify(event)}\n`)];
  }, /Native movie/);
});

test('a cancelled Feel job cannot qualify as full native proof even with every SDK case passing', () => {
  const proof = recordings();
  const recording = proof.find(({ job }) => job === 'feel-clock');
  assert.ok(recording.attempts[0].cases.every(({ result }) => result === 'passed'));
  recording.nativeJob.conclusion = 'cancelled';
  assert.throws(() => verifyRecordings(proof), /whole-job duration\/result disagrees with actual REST metadata/);
});

test('the workflow decoder JSON is retained as raw movie metadata and cannot disagree with it', () => {
  const proof = recordings();
  const movie = proof.flatMap(({ attempts }) => attempts.flatMap(({ artifacts }) => artifacts)).find(({ movie }) => movie);
  const textContent = JSON.stringify(movie.decode);
  movie.decodeSource = {
    name: 'native-movie-decoded.json', root: 0, path: 'native-movie-decoded.json', textContent,
    jsonContent: structuredClone(movie.decode), validation: 'json-parsed',
    bytes: Buffer.byteLength(textContent), sha256: createHash('sha256').update(textContent).digest('hex'),
  };
  assert.equal(verifyRecordings(proof).jobs, 27);
  movie.decodeSource.jsonContent.seconds += 1;
  movie.decodeSource.textContent = JSON.stringify(movie.decodeSource.jsonContent);
  movie.decodeSource.bytes = Buffer.byteLength(movie.decodeSource.textContent);
  movie.decodeSource.sha256 = createHash('sha256').update(movie.decodeSource.textContent).digest('hex');
  assert.throws(() => verifyRecordings(proof), /decoder metadata disagrees/);
});

test('the exact released SDK simulator-owned copy role preserves actual Duo/fold/Feel ownership', () => {
  const proof = recordings();
  for (const recording of proof.filter(({ job }) => /^(duo|fold|feel)-/.test(job))) {
    const ledger = recording.ownedLedgers[0].ledger;
    ledger.name = recording.job.startsWith('feel-') ? 'ouro-feel-phone' : 'ouro-duo-tour';
    recording.ownedLedgers = [{ ...ledgerEnvelope(ledger), path: `${recording.job}\\simulator-owned.json` }];
    for (const metadata of recording.attempts[0].sdkMetadata) {
      const devices = [...(metadata.jsonContent.devices ?? []),
        ...(metadata.jsonContent.testRuns ?? []).map(({ device }) => device)];
      devices.forEach((device) => { device.deviceName = ledger.name; });
      refreshMetadata(metadata);
    }
    if (recording.job.startsWith('feel-')) {
      recording.attempts[0].sdkMetadata.forEach((metadata) => {
        metadata.path = `shots\\${metadata.path}`;
        if (metadata.jsonContent.metadata) {
          metadata.jsonContent.metadata = metadata.jsonContent.metadata.replace('/native-metadata/', '/shots/native-metadata/');
          refreshMetadata(metadata);
        }
      });
      const log = recording.attempts[0].rawLogs[0];
      recording.attempts[0].rawLogs = [rawLog(log.path, log.textContent.replace('/native-metadata/', '/shots/native-metadata/'))];
    }
  }
  assert.equal(verifyRecordings(proof).jobs, 27);
  proof.find(({ job }) => job === 'duo-chat').ownedLedgers[0].path = 'renamed-owned.json';
  assert.throws(() => verifyRecordings(proof), /filename\/SDK name/);
  reject((proof) => {
    const metadata = proof.find(({ job }) => job === 'duo-chat').attempts[0].sdkMetadata[0];
    metadata.jsonContent.devices[0].deviceName = 'foreign-simulator';
    refreshMetadata(metadata);
  }, /actual SDK simulator names disagree/);
});

test('every retained prior native case is finite and a retry runs exactly prior failures', () => {
  for (const unknown of [true, false]) reject((proof) => {
    const recording = proof.find(({ job }) => job === 'duo-chat'), attempt = recording.attempts[0];
    const prior = structuredClone(attempt.cases[0]);
    if (unknown) prior.method = 'DuoTests/testDoesNotExist()';
    attempt.cases[0].rawOtherAttempts = [{ source: 'first.xcresult', cases: [prior], artifacts: [] }];
  }, /missing\/extra|missing\/extra method|unneeded/);
  const proof = recordings(), recording = proof.find(({ job }) => job === 'duo-back');
  const initial = structuredClone(recording.attempts[0]), uid = initial.cases[0].sdkRun.device.deviceId;
  initial.cases[1].result = 'failed';
  initial.artifacts.forEach((artifact) => { artifact.path = `first\\${artifact.path}`; });
  const final = recording.attempts[0];
  final.cases = [final.cases[1]];
  final.artifacts = final.artifacts.filter(({ method }) => method === final.cases[0].method);
  final.artifacts.forEach((artifact) => { artifact.path = `second\\${artifact.path}`; });
  final.sdkMetadata = sdkMetadata(final.cases, uid, 'second.xcresult');
  final.cases[0].databaseSource = `/Users/runner/work/_temp/${uid}/second.xcresult/database.sqlite3`;
  const source = `/Users/runner/work/_temp/${uid}/first.xcresult/database.sqlite3`;
  initial.cases.forEach((actual) => { actual.source = source; });
  final.cases[0].rawOtherAttempts = [
    { source: `/Users/runner/work/_temp/${uid}/empty.xcresult/database.sqlite3`, cases: [], artifacts: [] },
    { source, cases: initial.cases, artifacts: initial.artifacts },
  ];
  const text = initial.cases.map((actual) => {
    const method = actual.method.split('/')[1].replace('()', '');
    return `Test Case '-[DuoTests ${method}]' started.\n` +
      actual.contexts.map((value) => `    t = 1.0s HOUSESITTER_NATIVE_CONTEXT ${JSON.stringify(value)}\n`).join('') +
      actual.activities.map((title) => `    t = 1.0s ${title}\n`).join('') +
      `Test Case '-[DuoTests ${method}]' ${actual.result} (1.0 seconds).\n`;
  }).join('');
  final.rawLogs = [{ ...rawLog('first.log', text), databaseSource: source }];
  assert.equal(verifyRecordings(proof).jobs, 27);
  initial.cases[1].result = 'passed';
  assert.throws(() => verifyRecordings(proof), /unneeded/);
});

test('movie routing shares the original midnight method and uses separately sealed native profiles', () => {
  const plan = createPlan();
  const owners = plan.jobs.filter(({ movie }) => movie);
  assert.equal(owners.length, 1);
  assert.ok(owners[0].expected.some(({ method }) => method === 'HouseTests/testFireworksAtMidnightWithEveryMacWell()'));
  assert.ok(owners[0].estimatedSeconds < 600);
  const routed = new Map();
  for (const job of plan.jobs) {
    const group = routed.get(job.nativeProfile.key) ?? [];
    group.push(job.family);
    routed.set(job.nativeProfile.key, group);
    assert.equal(job.runner, null, 'the release seal, not a guessed host label, must resolve the runner');
  }
  assert.deepEqual([...new Set(routed.get('duo-fold'))].sort(), ['duo', 'fold']);
  assert.deepEqual([...new Set(routed.get('feel-phone'))], ['feel']);
});

test('every retained raw native log independently agrees with the current SDK case', () => {
  const proof = recordings(), attempt = proof.find(({ job }) => job === 'duo-chat').attempts[0];
  const actual = attempt.cases[0], method = actual.method.split('/')[1].replace('()', '');
  const textContent = `Test Case '-[DuoTests ${method}]' started.\n` +
    actual.contexts.map((value) => `    t = 1.0s HOUSESITTER_NATIVE_CONTEXT ${JSON.stringify(value)}\n`).join('') +
    actual.activities.map((title) => `    t = 1.0s ${title}\n`).join('') +
    `Test Case '-[DuoTests ${method}]' passed (1.0 seconds).\n`;
  const log = (textContent, path) => ({ path, root: 0, textContent, bytes: Buffer.byteLength(textContent),
    sha256: createHash('sha256').update(textContent).digest('hex') });
  attempt.rawLogs = [log(textContent, 'first.log'), log(textContent, 'test.log')];
  assert.equal(verifyRecordings(proof).jobs, 27);
  const wrong = textContent.replace(actual.activities.find((title) => gestureSignature(title)), 'Swipe right "Wrong screen"');
  attempt.rawLogs[1] = log(wrong, 'test.log');
  assert.throws(() => verifyRecordings(proof), /retained native log.*ordered activities/);
});

test('all non-PNG exports need a real existing non-skipped owner or an explicit raw diagnostic obligation', () => {
  reject((proof) => { proof[0].attempts[0].artifacts.push(textArtifact('extra.json', null)); }, /extra unassociated artifact/);
  reject((proof) => { proof[0].attempts[0].artifacts.push(textArtifact('extra.txt', null, 'unassociated text')); }, /extra unassociated artifact/);
  reject((proof) => { proof[0].attempts[0].artifacts.push(textArtifact('extra.json', 'FeelTests/testDoesNotExist()')); }, /unknown\/nonexistent method/);
  reject((proof) => {
    const recording = proof.find(({ attempts }) => attempts[0].cases.some(({ method }) => method === 'PagesTests/testSaveThePages()'));
    recording.attempts[0].artifacts.push(textArtifact('extra.json', 'PagesTests/testSaveThePages()'));
  }, /attached to skipped method/);
  reject((proof) => {
    const recording = proof.find(({ job }) => job === 'feel-clock');
    recording.attempts[0].artifacts.push(textArtifact('extra.json', recording.attempts[0].cases[0].method));
  }, /missing\/extra exported attachments/);
});

test('each repeated label needs distinct physical exports and consistent JSON/text capture identities', () => {
  reject((proof) => {
    const attempt = proof.find(({ job }) => job === 'feel-screens-13').attempts[0];
    const first = attempt.artifacts.find((artifact) => artifact.name.endsWith('.json'));
    const second = attempt.artifacts.findIndex((artifact) => artifact !== first && artifact.name === first.name);
    assert.ok(second >= 0);
    attempt.artifacts[second] = structuredClone(first);
  }, /duplicate physical exported artifact identity/);
  reject((proof) => {
    const attempt = proof.find(({ job }) => job === 'feel-screens-13').attempts[0];
    const first = attempt.artifacts.find((artifact) => artifact.name.endsWith('.json'));
    const second = attempt.artifacts.find((artifact) => artifact !== first && artifact.name === first.name);
    second.group = first.group;
  }, /duplicate\/missing\/inconsistent Feel capture/);
  reject((proof) => {
    const actual = proof.find(({ job }) => job === 'fold-open-13-house').attempts[0].cases[0];
    actual.activities.unshift(actual.activities[0]);
  }, /duplicate scene sequence/);
});

test('parsed content and raw log/database scenarios must agree, not only the XCTest result', () => {
  reject((proof) => {
    const actual = proof.find(({ job }) => job === 'feel-screens-13').attempts[0].cases[0];
    actual.logContexts = [{ job: 'feel-screens-22', method: actual.method, scenario: { hour: '22' } }];
  }, /contradictory raw log\/database scenario/);
  reject((proof) => { proof.find(({ job }) => job === 'feel-clock').attempts[0].artifacts[0].validation = 'signature-only'; }, /PNG needs/);
  reject((proof) => {
    const artifact = proof.find(({ job }) => job === 'feel-screens-13').attempts[0].artifacts.find(({ name }) => name.endsWith('.json'));
    artifact.jsonContent.passed = false;
  }, /inconsistent recorded JSON document/);
  reject((proof) => {
    const artifact = proof.find(({ job }) => job === 'feel-screens-13').attempts[0].artifacts.find(({ name }) => name.endsWith('.txt'));
    artifact.textContent = 'not the recorded check';
    artifact.bytes = Buffer.byteLength(artifact.textContent);
    artifact.sha256 = createHash('sha256').update(artifact.textContent).digest('hex');
  }, /inconsistent\/failed Feel JSON\/text content/);
});

test('the native parser rejects incomplete PNGs, malformed JSON and contradictory database/log contexts', () => {
  const result = spawnSync(pythonCommand, ['-B', '-m', 'unittest', 'discover', '-s', 'test', '-p', 'test_native_results.py'], { encoding: 'utf8', timeout: 60_000 });
  assert.equal(result.status, 0, result.stderr);
});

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
  // The test fixture consumes selection/context, not the verifier's newly completed SDK reference metadata.
  const selection = ({ schema, jobs }) => ({ schema, jobs: jobs.map(({ id, family, selectors, scenario, expected, environment }) =>
    ({ id, family, selectors, scenario, expected: expected.map(({ method, result }) => ({ method, result })), environment })) });
  assert.deepEqual(selection(JSON.parse(readFileSync(new URL('../app/UITests/NativeCases.json', import.meta.url)))), selection(plan));
});

test('one strict CI selector rejects empty, unknown, malformed and inconsistent scenario/selector input', () => {
  for (const path of ['scripts/native-plan.mjs', 'scripts/native-results.py', 'scripts/native-movie.swift', 'spec/native-reference.json', 'spec/native-duo-sdk.json', 'spec/native-fold-sdk.json', 'test/native-plan.test.mjs', 'test/test_native_results.py']) assert.equal(affectsApp([path]), true);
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
  const future = spawnSync(process.execPath, ['-e', `
const fs = require('node:fs');
const read = fs.readFileSync, list = fs.readdirSync;
fs.readdirSync = (...args) => [...list(...args), 'FutureUITests.swift'];
fs.readFileSync = (file, ...args) => String(file).endsWith('FutureUITests.swift') ? 'func testANewNativeJob() {}' : read(file, ...args);
require('node:module').syncBuiltinESMExports();
import('./scripts/native-plan.mjs').then(({assertInventory}) => {
  require('node:assert/strict').throws(() => assertInventory(), /unplanned native test source/);
}).catch(error => { console.error(error); process.exitCode = 1; });
`], { encoding: 'utf8', timeout: 10_000 });
  assert.equal(future.status, 0, future.stderr);
});

test('missing, extra, duplicate, nonexistent, skipped and scenario-inconsistent native records fail closed', () => {
  reject((proof) => proof.pop(), /missing jobs/);
  reject((proof) => proof.push(proof[0]), /duplicate recording/);
  reject((proof) => { proof[0].attempts[0].cases.pop(); }, /missing\/extra/);
  reject((proof) => { proof[0].attempts[0].cases[1] = proof[0].attempts[0].cases[0]; }, /duplicate method/);
  reject((proof) => { proof[0].attempts[0].cases[0].method = 'AppUITests/testDoesNotExist()'; }, /method/);
  reject((proof) => { proof[0].attempts[0].cases.find(({ result }) => result === 'passed').result = 'skipped'; }, /no new skips/);
  reject((proof) => { proof.find(({ job }) => job === 'feel-screens-13').attempts[0].cases[0].contexts = []; }, /scenario/);
  reject((proof) => { proof.find(({ job }) => job === 'feel-screens-13').attempts[0].cases[0].contexts[0].scenario = { hour: '22' }; }, /scenario/);
  reject((proof) => { const actual = proof.find(({ job }) => job === 'duo-houses-13').attempts[0].cases[0]; actual.contexts.push(actual.contexts[0]); }, /scenario/);
});

test('each state needs its actual checks and named real exported attachments, not just global method equality', () => {
  reject((proof) => { proof.find(({ job }) => job === 'fold-open-13-chat').attempts[0].cases[0].activities.shift(); }, /scene sequence/);
  reject((proof) => { const actual = proof.find(({ job }) => job === 'fold-open-13-chat').attempts[0].cases[0]; actual.activities.splice(actual.activities.findIndex((title) => title.startsWith('Ouro Feel:')), 1); }, /scenario checks/);
  reject((proof) => { proof.find(({ job }) => job === 'fold-open-13-chat').attempts[0].cases[0].activities.pop(); }, /scenario gesture/);
  reject((proof) => { proof.find(({ job }) => job === 'feel-screens-13').attempts[0].cases[0].attachments = []; }, /attachments/);
  reject((proof) => { proof.find(({ job }) => job === 'feel-clock').attempts[0].artifacts.shift(); }, /screenshot|exported attachments/);
  reject((proof) => { proof.find(({ job }) => job === 'feel-clock').attempts[0].artifacts.pop(); }, /exported scenario context/);
  reject((proof) => { proof.find(({ job }) => job === 'duo-houses-13').attempts[0].artifacts[0].width++; }, /dimension/);
  reject((proof) => { const attempt = proof.find(({ job }) => job === 'duo-houses-13').attempts[0]; attempt.artifacts.push(attempt.artifacts[0]); }, /duplicate/);
  reject((proof) => { proof[0].attempts[0].artifacts.find(({ movie }) => movie).movie = false; }, /real midnight movie/);
  reject((proof) => { proof[0].attempts[0].artifacts.find(({ movie }) => movie).seconds = 0; }, /real midnight movie/);
  reject((proof) => { proof[0].seconds = 600; }, /below 600/);
  reject((proof) => { proof[0].producers = []; }, /producer/);
});

test('raw attempts are retained and an exact failure-only retry cannot hide unrun tests', () => {
  const proof = recordings();
  const recording = proof.find(({ job }) => job === 'duo-chat');
  const first = recording.attempts[0];
  recording.attempts.push(structuredClone(first));
  first.cases[0].result = 'failed';
  first.sdkMetadata = sdkMetadata(first.cases, first.cases[0].sdkRun.device.deviceId);
  recording.attempts[1].sdkMetadata = sdkMetadata(recording.attempts[1].cases, first.cases[0].sdkRun.device.deviceId, 'retry.xcresult');
  assert.equal(verifyRecordings(proof).jobs, createPlan().jobs.length);
  assert.equal(first.cases[0].result, 'failed');
  reject((proof) => {
    const recording = proof.find(({ job }) => job === 'duo-chat');
    recording.attempts[0].cases[0].result = 'failed';
    recording.attempts.push({ job: recording.job, cases: [], artifacts: [],
      sdkMetadata: sdkMetadata([], recording.attempts[0].cases[0].sdkRun.device.deviceId, 'empty.xcresult') });
  }, /no-test retry/);
  reject((proof) => { proof[0].attempts.push(structuredClone(proof[0].attempts[0])); }, /unneeded/);
});

test('the actual reader retains repeated original methods and rejects unfinished/no-case native logs', () => {
  const python = spawnSync(pythonCommand, ['-B', '-c', `
import runpy
import sqlite3
import struct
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
connection=sqlite3.connect(':memory:')
connection.executescript("""
CREATE TABLE TestCases(identifier TEXT);
CREATE TABLE TestCaseRuns(testCase_fk INTEGER,result TEXT,duration REAL);
CREATE TABLE Activities(parent_fk INTEGER,testCaseRun_fk INTEGER,title TEXT,startTime REAL);
CREATE TABLE Attachments(activity_fk INTEGER,name TEXT,uniformTypeIdentifier TEXT,uuid TEXT,timestamp REAL);
INSERT INTO TestCases VALUES ('FeelTests/testEveryScreen()');
INSERT INTO TestCaseRuns VALUES (1,'Success',1);
INSERT INTO TestCaseRuns VALUES (1,'Success',2);
INSERT INTO Activities VALUES (NULL,1,'case root',0);
INSERT INTO Activities VALUES (1,NULL,'Ouro Feel: the words are whole',1);
INSERT INTO Activities VALUES (2,NULL,'HOUSESITTER_NATIVE_CONTEXT {"job":"feel-screens-13","method":"FeelTests/testEveryScreen()","scenario":{"hour":"13"}}',2);
INSERT INTO Activities VALUES (NULL,2,'second raw record',3);
INSERT INTO Attachments VALUES (2,'actual.json','public.json','uuid',1);
""")
with patch.object(Path,'rglob',lambda self,pattern: iter([Path('result.xcresult/database.sqlite3')] if pattern=='database.sqlite3' else [])), patch.object(Path,'is_file',return_value=False), patch.object(sqlite3,'connect',return_value=connection):
    cases=m['read_cases'](Path('.'))
assert len(cases)==2 and cases[0]['contexts'][0]['job']=='feel-screens-13'
assert cases[0]['attachments'][0]['name']=='actual.json'
assert 'Ouro Feel: the words are whole' in cases[0]['activities']
assert not cases[1]['contexts'] and not cases[1]['attachments']
def atom(kind,payload): return struct.pack('>I4s',8+len(payload),kind)+payload
header=b'\\x00'*12+struct.pack('>II',1000,12900)
samples=b'\\x00'*8+struct.pack('>I',387)
movie=atom(b'ftyp',b'isom')+atom(b'moov',atom(b'mvhd',header)+atom(b'trak',atom(b'mdia',atom(b'minf',atom(b'stbl',atom(b'stsz',samples))))))+atom(b'mdat',b'recorded-samples')
try: m['movie_metadata'](movie)
except ValueError: pass
else: raise AssertionError('sample counts without codec/tables/playable media are not movie proof')
try: m['movie_metadata'](atom(b'ftyp',b'isom'))
except ValueError: pass
else: raise AssertionError('an empty MP4 header is not a movie')
`], { encoding: 'utf8' });
  assert.equal(python.status, 0, python.stderr);
});
