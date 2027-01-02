import './setup.mjs';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { advance, bounded, BUDGET_MS, EVERY_MS, fileOf, observe, pass, readHealth, renderHealth, securityProcess, STATUS_SCRIPT } from '../src/keychain-health.mjs';
import { readIncidents, realTell, startTurn } from '../src/recovery.mjs';
import { promptDelivery, readPromptCauses } from '../src/prompt-delivery.mjs';
import { tellOfPrompts } from '../src/prompts.mjs';
import { EventEmitter } from 'node:events';

const start = Date.parse('2026-12-28T22:40:00Z');
const sample = (status, process = '1:before') => ({ status, process, ...(status === 'unknown' ? { why: 'status check timed out' } : {}) });
function fixture(t) {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'keychain-health-'));
  t.after(() => fs.rmSync(state, { recursive: true, force: true }));
  return state;
}

test('the first sign-in symptom has a doctor check: one observed lock, not a revoked sign-in or invented start time', async (t) => {
  const state = fixture(t), messages = [];
  const step = (status, i, process) => pass({ state, now: start + i * EVERY_MS, check: async () => sample(status, process), tell: async (text, metadata) => { messages.push({ text, metadata }); return { ok: true, admitted: true, inboundKey: metadata.inboundKey }; } });
  await step('unlocked', 0);
  const lock = await step('locked', 1, '2:after');
  assert.equal(messages.length, 1);
  assert.equal(messages[0].text, renderHealth(lock), 'doctor and notice share the same factual line');
  assert.match(messages[0].text, /locked \(checked 2026-12-28T22:45:00Z\)/);
  assert.match(messages[0].text, /process changed between observations/);
  assert.doesNotMatch(messages[0].text, /locked since|crashed|sign-in is revoked|22:40/);
  assert.match(messages[0].text, /Don't sign in again based on this symptom/);
  assert.equal(lock.episode.first_observed_at, '2026-12-28T22:45:00Z');
  assert.deepEqual(messages[0].metadata, { incident: { id: lock.episode.id, phase: 'incident' }, actionable: true, inboundKey: `${lock.episode.id}:incident`, logged: 'keychain incident (content not kept)' });
  await step('locked', 2, '3:again');
  const unknown = await step('unknown', 3);
  assert.equal(unknown.episode.id, lock.episode.id);
  assert.match(renderHealth(unknown), /unknown.*continued lock is not confirmed/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(state, 'prompt-causes.json'))).causes[0].status, 'unknown');
  await step('locked', 4);
  assert.equal(messages.length, 1, 'replacement prompts and process changes do not split the cause');
  const recovered = await step('unlocked', 5);
  assert.equal(recovered.episode, null);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(state, 'prompt-causes.json'))).causes, [{ key: 'login-keychain', episode: lock.episode.id, status: 'recovered', inboundKey: `${lock.episode.id}:incident`, windows: [] }]);
  assert.equal(messages.length, 2);
  assert.match(messages[1].text, /status answered unlocked.*does not verify sign-ins/);
  assert.equal(messages[1].metadata.incident.id, lock.episode.id);
  await step('unlocked', 6);
  const again = await step('locked', 7);
  assert.notEqual(again.episode.id, lock.episode.id);
  assert.equal(messages.length, 3);
  assert.deepEqual(readIncidents(state).map((r) => r.phase), ['incident', 'recovery', 'incident']);
});

test('cause records publish the exact incident key before admission and retain it through retries, unknown and recovery', async (t) => {
  const state = fixture(t), file = path.join(state, 'prompt-causes.json');
  const other = { key: 'other-cause', episode: 'other-episode', status: 'active', inboundKey: 'other-episode:incident', windows: [{ owner: 'SyntheticOwner', id: 1 }] };
  fs.writeFileSync(file, JSON.stringify({ causes: [other] }));
  const causes = () => JSON.parse(fs.readFileSync(file)).causes;
  const expected = (id, status) => ({ key: 'login-keychain', episode: id, status, inboundKey: `${id}:incident`, windows: [] });
  await pass({ state, now: start, check: async () => sample('unknown') });
  assert.deepEqual(causes(), [other], 'unknown alone cannot invent an incident or membership');
  let id;
  const attempts = [];
  const tell = (status, accepted) => async (text, meta) => {
    id ??= readHealth(state).episode.id;
    assert.deepEqual(causes(), [other, expected(id, status)], 'the cause is durable before either producer can notice it');
    assert.equal(meta.inboundKey, `${id}:${meta.incident.phase}`);
    assert.equal(meta.actionable, true);
    attempts.push(meta.inboundKey);
    return { ok: true, admitted: accepted, inboundKey: meta.inboundKey };
  };
  await assert.rejects(pass({ state, now: start + EVERY_MS, check: async () => sample('locked'), tell: tell('active', false) }), /not accepted/);
  assert.equal(readHealth(state).pending.length, 1, 'publishing a cause is not delivery');
  await assert.rejects(pass({ state, now: start + 2 * EVERY_MS, check: async () => sample('unknown'), tell: tell('unknown', false) }), /not accepted/);
  assert.equal(readHealth(state).episode.id, id);
  await pass({ state, now: start + 2 * EVERY_MS + 1, check: () => { throw new Error('not due'); }, tell: tell('unknown', true) });
  assert.equal(readHealth(state).pending.length, 0);
  await pass({ state, now: start + 3 * EVERY_MS, check: async () => sample('unlocked'), tell: tell('recovered', true) });
  assert.deepEqual(attempts, [`${id}:incident`, `${id}:incident`, `${id}:incident`, `${id}:recovery`]);
  const next = await pass({ state, now: start + 4 * EVERY_MS, check: async () => sample('locked'), tell: async (text, meta) => {
    assert.notEqual(meta.incident.id, id);
    assert.deepEqual(causes(), [other, expected(meta.incident.id, 'active')]);
    assert.equal(meta.inboundKey, `${meta.incident.id}:incident`);
    return { ok: true, admitted: true, inboundKey: meta.inboundKey };
  } });
  assert.notEqual(next.episode.id, id);
  assert.deepEqual(readIncidents(state).map((r) => [r.id, r.phase]), [[id, 'incident'], [id, 'recovery'], [next.episode.id, 'incident']]);
});

test('new episodes cannot reuse an admitted key when observations have the same timestamp', () => {
  const first = advance({}, sample('locked'), start);
  const recovered = advance(first, sample('unlocked'), start);
  const next = advance(recovered, sample('locked'), start);
  assert.notEqual(next.episode.id, first.episode.id);
  assert.deepEqual(next.pending.map((p) => [p.id, p.phase]), [[first.episode.id, 'incident'], [first.episode.id, 'recovery'], [next.episode.id, 'incident']]);
  const unknown = advance(next, sample('unknown'), start - EVERY_MS);
  assert.equal(unknown.episode.id, next.episode.id, 'clock rollback and unknown cannot rename an established key');
});

test('ambiguous or failed observations do not infer a lock, a restart, or recovery', () => {
  const first = advance({}, sample('locked'), start);
  assert.equal(first.process_changed_at, undefined, 'first process observation cannot establish a restart');
  const missing = advance(first, sample('unknown', null), start + EVERY_MS);
  assert.equal(missing.episode.id, first.episode.id);
  assert.equal(missing.process_changed_at, undefined);
  assert.equal(missing.pending.length, 1);
  const initialUnknown = advance({}, sample('unknown'), start);
  assert.equal(initialUnknown.episode, undefined);
  assert.equal(initialUnknown.pending.length, 0);
  assert.throws(() => advance({}, { status: 'broken' }, start), /Invalid keychain status/);
});

test('only non-secret status flags confirm a lock or unlocked state; failures and arbitrary diagnostics stay unknown', async () => {
  const ps = ' 42 Mon Dec 28 22:40:00 2026 /usr/sbin/securityd\n 99 Mon Dec 28 22:41:00 2026 /usr/bin/other\n';
  assert.equal(securityProcess(ps), '42:Mon Dec 28 22:40:00 2026');
  assert.equal(securityProcess(ps + ps), null);
  assert.equal(securityProcess('42 00:01 securityd'), null);
  for (const [answer, status, why] of [
    [{ stdout: '{"desktop":true,"flags":7}', code: 0 }, 'unlocked', undefined],
    [{ stdout: '{"desktop":true,"flags":6}', code: 0 }, 'locked', undefined],
    [{ stdout: '{"osStatus":-25293}', code: 0 }, 'unknown', 'status API returned -25293'],
    [{ stdout: 'PRIVATE_DIAGNOSTIC', code: 0 }, 'unknown', 'invalid status metadata'],
    [{ stdout: '{"desktop":true,"flags":8}', code: 0 }, 'unknown', 'invalid status metadata'],
    [{ stdout: '{"flags":1}', code: 0 }, 'unknown', 'invalid status metadata'],
    [{ stdout: '{"desktop":false}', code: 0 }, 'unknown', 'this session is not the desktop login'],
    [{ stdout: '{}', code: 0 }, 'unknown', 'invalid status metadata'],
    [{ stdout: '{"desktop":true,"flags":1}', code: 1 }, 'unknown', 'status helper failed'],
    [{ stdout: '{"desktop":true,"flags":1}', code: 0, failed: true }, 'unknown', 'status helper failed'],
    [{ stdout: '{"desktop":true,"flags":0}', code: 0, timedOut: true }, 'unknown', 'status check timed out'],
  ]) {
    const calls = [];
    const result = await observe({ platform: 'darwin', exec: async (file, args, options) => {
      calls.push({ file, args, options });
      return calls.length === 1 ? { code: 0, stdout: ps } : answer;
    } });
    assert.equal(result.status, status);
    assert.equal(result.why, why);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0].args, ['-axo', 'pid=,lstart=,comm=']);
    assert.ok(calls.every((c) => c.options.timeoutMs > 0 && c.options.timeoutMs <= BUDGET_MS));
    assert.equal(calls[1].args.at(-1), STATUS_SCRIPT);
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE_DIAGNOSTIC/);
  }
  assert.equal((await observe({ platform: 'win32', exec: () => { throw new Error('must not run'); } })).status, 'unknown');
});

test('bounded simulated helper is killed, reaped and leaves no lingering process on timeout or excess output', async () => {
  for (const script of [
    'process.stdout.write("ready"); setInterval(() => {}, 1000)',
    'process.stdout.write("x".repeat(8192)); setInterval(() => {}, 1000)',
  ]) {
    let child;
    const started = Date.now();
    const result = await bounded(process.execPath, ['-e', script], { timeoutMs: 250, spawnFn: (file, args, options) => {
      assert.deepEqual(options.stdio, ['ignore', 'pipe', 'ignore']);
      assert.equal(options.shell, undefined);
      child = spawn(file, args, options);
      return child;
    } });
    assert.ok(result.timedOut || result.failed);
    assert.ok(Date.now() - started < 5000);
    assert.ok(child.exitCode !== null || child.signalCode !== null);
    assert.throws(() => process.kill(child.pid, 0), { code: 'ESRCH' });
  }
  const failed = await bounded(path.join(os.tmpdir(), 'missing-keychain-helper'), [], { timeoutMs: 100 });
  assert.equal(failed.failed, true);
});

test('failed notice and recovery are retained in order; doctor cannot consume delivery or repeat an observation', async (t) => {
  const state = fixture(t), calls = [];
  const check = async () => sample('locked');
  await assert.rejects(pass({ state, now: start, check, tell: async () => ({ ok: false, error: 'synthetic send failure' }) }), /not accepted/);
  assert.equal(readHealth(state).pending.length, 1);
  const doctor = await pass({ state, now: start + 1, check: () => { throw new Error('not due'); } });
  assert.equal(doctor.pending.length, 1);
  const recovery = await pass({ state, now: start + EVERY_MS, check: async () => sample('unlocked') });
  assert.deepEqual(recovery.pending.map((p) => p.phase), ['incident', 'recovery']);
  await pass({ state, now: start + EVERY_MS + 1, tell: async (text, meta) => { calls.push(meta.incident.phase); return { ok: true, admitted: true, inboundKey: meta.inboundKey }; } });
  assert.deepEqual(calls, ['incident', 'recovery']);
  assert.equal(readHealth(state).pending.length, 0);
  assert.equal(readIncidents(state).length, 2);
  assert.equal(fs.readdirSync(state).some((f) => f.endsWith('.lock') || f.endsWith('.new')), false);
});

test('concurrent observers cannot send duplicates and a failed check releases only its own claim', async (t) => {
  const state = fixture(t);
  let ready, finish;
  const entered = new Promise((r) => { ready = r; });
  const release = new Promise((r) => { finish = r; });
  const first = pass({ state, now: start, check: async () => { ready(); await release; return sample('locked'); } });
  await entered;
  await assert.rejects(pass({ state, now: start, check: () => { throw new Error('must not observe'); } }), /Another keychain observation/);
  finish();
  await first;
  assert.equal(readHealth(state).pending.length, 1);
  await assert.rejects(pass({ state, force: true, check: async () => { throw new Error('synthetic check failure'); } }), /synthetic check failure/);
  assert.equal(fs.readdirSync(state).some((f) => f.endsWith('.lock')), false);
  fs.writeFileSync(fileOf(state), '{broken');
  await assert.rejects(pass({ state }), SyntaxError);
});

test('a session without the desktop, such as SSH, changes nothing and says whose reading it shows', async (t) => {
  const state = fixture(t), away = async () => ({ status: 'unknown', why: 'this session is not the desktop login', elsewhere: true, process: '9:other' });
  assert.match(renderHealth(await pass({ state, force: true, check: away })), /this session.*can't read.*No scheduled check has read it yet/);
  assert.equal(fs.existsSync(fileOf(state)), false);
  await pass({ state, now: start, check: async () => sample('unlocked') });
  const saved = fs.readFileSync(fileOf(state), 'utf8');
  const seen = await pass({ state, now: start + EVERY_MS, check: away });
  assert.match(renderHealth(seen), /this session.*can't read.*Last reading there: unlocked \(checked 2026-12-28T22:40:00Z\)/);
  assert.equal(fs.readFileSync(fileOf(state), 'utf8'), saved);
  assert.equal(readIncidents(state).length, 0);
});

test("a dead observer's claim whose PID went to another program does not block the next check", async (t) => {
  const state = fixture(t), claim = path.join(state, `keychain-health.${process.ppid}.00000000-0000-0000-0000-000000000000.lock`);
  fs.writeFileSync(claim, '');
  await assert.rejects(pass({ state, now: start, check: async () => sample('locked') }), /Another keychain observation/);
  fs.utimesSync(claim, new Date('2020-01-01'), new Date('2020-01-01'));
  assert.equal((await pass({ state, now: start, check: async () => sample('locked') })).status, 'locked');
  assert.equal(fs.existsSync(claim), false);
});

test('a restart of the Mac is no securityd crash, a crash shows through a check that hangs, and an unlock ends it', () => {
  const before = advance({}, sample('unlocked'), start), later = start + EVERY_MS;
  assert.equal(advance(before, { ...sample('locked', '2:after'), booted_at: start + 1000 }, later).process_changed_at, undefined);
  const hung = advance(before, { ...sample('unknown', '2:after'), booted_at: start - 1000 }, later);
  assert.match(renderHealth(hung), /unknown.*process changed between observations.*check it before signing in again/);
  assert.equal(hung.pending.length, 0);
  const booted = advance(before, { ...sample('unknown', null), booted_at: start + 1000 }, later);
  assert.equal(advance(booted, { ...sample('locked', '2:after'), booted_at: start + 1000 }, later + EVERY_MS).process_changed_at, undefined);
  assert.equal(advance(hung, sample('unlocked', '2:after'), later + EVERY_MS).process_changed_at, undefined);
});

test('real local doctor text, JSON and exit status agree with stored health; blocked keychain skips item lookups', (t) => {
  const home = fixture(t), root = fileURLToPath(new URL('..', import.meta.url));
  const config = path.join(home, 'config.json');
  process.env.FIXTURE_SAFE_VALUE = 'synthetic';
  t.after(() => { delete process.env.FIXTURE_SAFE_VALUE; });
  fs.writeFileSync(config, JSON.stringify({ macs: { studio: { mac_password: 'keychain:fixture/status-only', outbox: { token: 'env:FIXTURE_SAFE_VALUE' } } } }));
  for (const [metadata, status] of [['{"desktop":true,"flags":6}', 'locked'], ['{"osStatus":-25293}', 'unknown']]) {
    const run = (args) => spawnSync(process.execPath, [
      '--experimental-strip-types', '--disable-warning=ExperimentalWarning',
      '--import', new URL('fixtures/keychain-doctor.mjs', import.meta.url).href,
      path.join(root, 'bin', 'housesitter.mjs'), 'doctor', ...args,
    ], { encoding: 'utf8', timeout: 15000, env: { ...process.env, FIXTURE_HOME: home, FIXTURE_STATUS: metadata, HOUSESITTER_CONFIG: config } });
    const text = run([]);
    assert.equal(text.status, 1, text.stderr);
    assert.match(text.stdout, new RegExp(`login keychain: ${status}`), text.stderr);
    assert.match(text.stdout, /Mac password \(not checked: login keychain status is/);
    assert.match(text.stdout, /outbox token ✓/);
    const json = run(['--json']);
    assert.equal(json.status, 1, json.stderr);
    const out = JSON.parse(json.stdout);
    assert.equal(out.keychain_health.status, status);
    assert.ok(out.lines.includes(renderHealth(out.keychain_health)));
    assert.equal(readHealth(path.join(home, 'Library', 'Caches', 'housesitter', 'restart-copilot')).status, status === 'unknown' ? 'locked' : status, 'a reading doctor could not make replaces nothing');
  }
});

test('doctor still reports everything else when the keychain check fails or this session cannot tell', (t) => {
  const home = fixture(t), root = fileURLToPath(new URL('..', import.meta.url)), state = path.join(home, 'Library', 'Caches', 'housesitter', 'restart-copilot');
  const config = path.join(home, 'config.json');
  fs.writeFileSync(config, JSON.stringify({ macs: { studio: { mac_password: 'keychain:fixture/status-only' } } }));
  fs.mkdirSync(state, { recursive: true });
  const run = () => spawnSync(process.execPath, [
    '--experimental-strip-types', '--disable-warning=ExperimentalWarning',
    '--import', new URL('fixtures/keychain-doctor.mjs', import.meta.url).href,
    path.join(root, 'bin', 'housesitter.mjs'), 'doctor',
  ], { encoding: 'utf8', timeout: 15000, env: { ...process.env, FIXTURE_HOME: home, FIXTURE_STATUS: '{"desktop":false}', HOUSESITTER_CONFIG: config } });
  const away = run();
  assert.equal(away.status, 0, away.stderr);
  assert.match(away.stdout, /login keychain: this session.*can't read[^]*studio:.*Mac password \(not checked: this session can't read the login keychain\)/);
  fs.writeFileSync(fileOf(state), JSON.stringify(advance({}, sample('locked'), start)));
  const locked = run();
  assert.equal(locked.status, 1, locked.stderr);
  assert.match(locked.stdout, /Last reading there: locked/);
  const claim = path.join(state, `keychain-health.${process.pid}.00000000-0000-0000-0000-000000000000.lock`);
  fs.writeFileSync(claim, '');
  const busy = run();
  assert.equal(busy.status, 1, busy.stderr);
  assert.match(busy.stdout, /login keychain: could not check now \(Another keychain observation.*Last reading: locked.*Don't sign in again/);
  fs.unlinkSync(claim);
  fs.writeFileSync(fileOf(state), '{broken');
  const broken = run();
  assert.equal(broken.status, 1);
  assert.match(broken.stdout, /login keychain: could not check now \(.*JSON.*\)[^]*studio: 0 endpoint/, broken.stderr);
});

test('unconfirmed admission never consumes an event, and retries use the same phase key', async (t) => {
  const state = fixture(t), keys = [];
  const attempt = (answer) => pass({ state, now: start, check: async () => sample('locked'), tell: async (text, meta) => { keys.push(meta.inboundKey); return answer(meta); } });
  await assert.rejects(attempt(() => ({ ok: true })), /durable admission was not confirmed/);
  await assert.rejects(attempt((meta) => ({ ok: 'false', admitted: true, inboundKey: meta.inboundKey })), /not accepted/);
  await assert.rejects(attempt((meta) => ({ ok: true, admitted: 'true', inboundKey: meta.inboundKey })), /not accepted/);
  await assert.rejects(attempt((meta) => ({ ok: 1, admitted: 1, inboundKey: meta.inboundKey })), /not accepted/);
  await assert.rejects(attempt((meta) => ({ ok: true, admitted: true, inboundKey: `${meta.inboundKey}-wrong` })), /not accepted/);
  await assert.rejects(pass({ state, now: start, deliver: true }), /adapter is unavailable/);
  await attempt((meta) => ({ ok: true, admitted: true, inboundKey: meta.inboundKey }));
  assert.equal(new Set(keys).size, 1);
  assert.equal(readHealth(state).pending.length, 0);
});

test('recovery stays pending without support or an exact boolean receipt, even after the incident was admitted', async (t) => {
  const state = fixture(t), keys = [];
  await pass({ state, now: start, check: async () => sample('locked'), tell: async (text, meta) => ({ ok: true, admitted: true, inboundKey: meta.inboundKey }) });
  await assert.rejects(pass({ state, now: start + EVERY_MS, check: async () => sample('unlocked'), deliver: true }), /adapter is unavailable/);
  assert.equal(readHealth(state).status, 'unlocked');
  assert.deepEqual(readHealth(state).pending.map((p) => p.phase), ['recovery']);
  for (const answer of [null, { ok: true }, { ok: true, admitted: true, inboundKey: 'wrong' }, { ok: true, admitted: 'true' }, { ok: 'true', admitted: true }]) {
    await assert.rejects(pass({ state, now: start + EVERY_MS, tell: async (text, meta) => {
      keys.push(meta.inboundKey);
      assert.equal(meta.actionable, true);
      assert.equal(meta.logged, 'keychain recovery (content not kept)');
      return answer;
    } }), /not accepted/);
    assert.equal(readHealth(state).pending.length, 1);
  }
  await pass({ state, now: start + EVERY_MS, tell: async (text, meta) => { keys.push(meta.inboundKey); return { ok: true, admitted: true, inboundKey: meta.inboundKey }; } });
  assert.equal(new Set(keys).size, 1);
  assert.equal(readHealth(state).pending.length, 0);
});

test('a notice that can never be sent does not hold up its recovery or the next incident, and any other failure still does', async (t) => {
  const state = fixture(t), told = [];
  let refusal = { ok: false, blocked: true, error: 'synthetic refusal' };
  const tell = async (text, { inboundKey }) => (inboundKey === closed ? refusal : (told.push(inboundKey), { ok: true, admitted: true, inboundKey }));
  let closed;
  const at = (n, status) => pass({ state, now: start + n * EVERY_MS, check: async () => sample(status), tell });
  closed = `${(await pass({ state, now: start, check: async () => sample('locked') })).episode.id}:incident`;
  await assert.rejects(at(1, 'unlocked'), /not accepted: synthetic refusal/);
  await assert.rejects(at(2, 'locked'), /not accepted/);
  for (const settled of ['true', 1]) {
    refusal = { ok: false, settled };
    await assert.rejects(at(2, 'locked'), /not accepted/);
  }
  assert.deepEqual(told, []);
  refusal = { ok: false, blocked: true, settled: true, error: 'synthetic refusal' };
  const next = await at(2, 'locked');
  assert.deepEqual(told, [closed.replace(/incident$/, 'recovery'), `${next.episode.id}:incident`]);
  assert.deepEqual(readHealth(state).pending, []);
  await at(3, 'locked');
  assert.equal(told.length, 2);
});

test('a notice held for another recipient goes when that recipient is back, and never after its own recovery', async (t) => {
  for (const back of [true, false]) {
    const state = fixture(t), told = [];
    let away = true;
    const at = (n, status) => pass({ state, now: start + n * EVERY_MS, check: async () => sample(status), tell });
    const first = `${(await pass({ state, now: start, check: async () => sample('locked') })).episode.id}:incident`;
    const tell = async (text, { inboundKey }) => (away && inboundKey === first ? { ok: false, blocked: true, heldAlone: true, error: 'synthetic other recipient' } : (told.push(inboundKey), { ok: true, admitted: true, inboundKey }));
    await assert.rejects(at(1, 'locked'), /not accepted: synthetic other recipient/);
    assert.deepEqual(readHealth(state).pending.map((p) => p.phase), ['incident']);
    if (back) away = false;
    await at(2, back ? 'locked' : 'unlocked');
    assert.deepEqual(told, [back ? first : first.replace(/incident$/, 'recovery')]);
    assert.deepEqual(readHealth(state).pending, []);
    const next = await at(3, back ? 'unlocked' : 'locked');
    assert.equal(told.length, 2);
    assert.equal(told[1], back ? first.replace(/incident$/, 'recovery') : `${next.episode.id}:incident`);
  }
});

function joinedFixture(t) {
  const state = fixture(t), admitted = new Set(), requests = [];
  const protocol = 'housesitter-prompt/1';
  const tell = realTell({ state, agent: 'synthetic-agent', recipient: { protocol, program: [process.execPath] },
    promptExecute: async (_, request) => {
      if (request.kind === 'capabilities') return { protocol, authorized: true, can_act: true, idempotent: true };
      requests.push(request);
      admitted.add(request.inbound_key);
      return { protocol, inbound_key: request.inbound_key, accepted: true };
    } });
  const run = (status, minute, send = tell) => pass({ state, now: start + minute * 60000, check: async () => sample(status), tell: send });
  const window = { key: 'SecurityAgent 7', owner: 'SecurityAgent', at: new Date(start).toISOString() };
  const causes = () => readPromptCauses(state).map((c) => ({ ...c, windows: [{ owner: 'SecurityAgent', id: 7 }] }));
  const show = (up, minute, send = tell, membership = causes()) => tellOfPrompts(up ? [window] : [], send, {
    state, name: 'Synthetic Mac', now: start + minute * 60000, causes: membership,
    deps: { loginSession: () => 'synthetic-login', words: async () => null, log: async () => '', ps: async () => '', jobs: async () => new Map() },
  });
  return { state, tell, run, show, admitted, requests };
}

test('joined keychain and prompt producers share admission in either order, but actual empty membership stays separate', async (t) => {
  for (const producerFirst of [true, false]) {
    const r = joinedFixture(t);
    const first = await pass({ state: r.state, now: start, check: async () => sample('locked') });
    assert.deepEqual(readPromptCauses(r.state)[0].windows, [], 'membership below is synthetic, not a detector observation');
    const key = `${first.episode.id}:incident`;
    if (producerFirst) await r.run('locked', 5);
    await r.show(true, 6);
    if (!producerFirst) await r.run('locked', 6);
    assert.deepEqual([...r.admitted], [key]);
    await r.show(true, 12);
    await r.run('unknown', 15);
    await r.run('unlocked', 20);
    assert.deepEqual([...r.admitted], [key, `${first.episode.id}:recovery`]);
    assert.match(r.requests.find((request) => request.inbound_key.endsWith(':recovery')).message, /recovered/);
    assert.deepEqual(readHealth(r.state).pending, []);
  }
  const r = joinedFixture(t);
  await r.run('locked', 0);
  await r.show(true, 6, r.tell, readPromptCauses(r.state));
  assert.equal(r.admitted.size, 2, 'a concurrent prompt is not evidence it belongs to the lock');
});

for (const [outcome, end] of [
  ['sent', () => ({ ok: true })],
  ['never sent', () => ({ ok: false, notSent: true })],
  ['failed ambiguously', () => ({ ok: false })],
  ['timed out', () => ({ ok: false, timedOut: true })],
  ['interrupted', () => { throw new Error('synthetic interruption'); }],
]) for (const closed of [false, true]) test(`joined unheard incident: information ${outcome}, prompt ${closed ? 'closed' : 'open'}`, async (t) => {
  const r = joinedFixture(t);
  const first = await pass({ state: r.state, now: start, check: async () => sample('locked') });
  const key = `${first.episode.id}:incident`;
  let information = 0;
  const missing = async (_, options) => {
    if (options.actionable) return { ok: false, blocked: true, missingRecipient: true };
    information++;
    return end();
  };
  if (outcome === 'interrupted') await assert.rejects(r.show(true, 6, missing), /synthetic interruption/);
  else await r.show(true, 6, missing);
  assert.equal(information, 1);
  if (closed) await r.show(false, 8);
  const ledger = () => JSON.parse(fs.readFileSync(path.join(r.state, 'prompt-delivery.json')));
  assert.equal(ledger().episodes[0].status, 'pending', 'closing a named prompt cannot recover the keychain');
  if (outcome === 'sent' || outcome === 'never sent') await r.run('locked', 10);
  else await assert.rejects(r.run('locked', 10), /not accepted/);
  assert.deepEqual([...r.admitted], outcome === 'never sent' ? [key] : []);
  assert.deepEqual(readHealth(r.state).pending.map((p) => p.phase), ['sent', 'never sent'].includes(outcome) ? [] : ['incident']);
  if (!closed) await r.show(true, 90, async (text, options) => {
    if (options.actionable) return r.tell(text, options);
    information++;
    return { ok: false, notSent: true };
  });
  assert.ok((outcome === 'sent' ? 1 : 0) + r.admitted.size <= 1, 'one notice at most before recovery');
  if (outcome === 'never sent') assert.equal(information, 1, 'the admitted incident never also retries its information notice');
  await r.run('unlocked', 95);
  await r.run('locked', 100);
  await r.run('unlocked', 105);
  assert.deepEqual([...r.admitted].map((k) => k.split(':').at(-1)), outcome === 'never sent'
    ? ['incident', 'recovery', 'incident', 'recovery'] : ['recovery', 'incident', 'recovery']);
  assert.equal(r.admitted.size, new Set(r.requests.map((request) => request.inbound_key)).size);
  assert.deepEqual(readHealth(r.state).pending, []);
});

test('the real information sender distinguishes no program from uncertain delivery or an unreadable receipt', async (t) => {
  for (const [notSent, unreadable] of [[true, false], [false, false], [true, true]]) {
    const state = fixture(t), home = path.join(state, 'synthetic-home');
    const bin = path.join(home, '.local', 'bin', 'ouro-v2');
    const bundle = path.join(home, 'AgentBundles', 'synthetic-agent.ouro', 'state');
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    fs.mkdirSync(bundle, { recursive: true });
    fs.writeFileSync(bin, '');
    fs.writeFileSync(path.join(bundle, 'ouro.db'), '');
    const tell = realTell({ state, home, agent: 'synthetic-agent', recipient: undefined,
      has: () => { if (unreadable) throw new Error('synthetic unreadable receipt'); return false; },
      turn: async () => ({ code: 1, notSent }), messageRun: async () => { throw new Error('unexpected ordinary sender'); } });
    const result = await tell('Synthetic information', { informational: true, inboundKey: 'synthetic-incident', logged: 'synthetic information' });
    assert.equal(result.ok, false);
    assert.equal(result.notSent === true, notSent && !unreadable);
  }
  const state = fixture(t), child = new EventEmitter();
  child.unref = () => {};
  const result = await startTurn({ state, home: state, quiet: true, spawn: () => {
    process.nextTick(() => child.emit('error', new Error('synthetic missing executable')));
    return child;
  } });
  assert.equal(result.notSent, true);
});

test('legacy information that cannot start is never sent, but a program exit is uncertain', (t) => {
  const state = fixture(t);
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import child from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    let code;
    child.execFile = (_, __, ___, done) => done(Object.assign(new Error('synthetic failure'), { code }), '', '');
    syncBuiltinESMExports();
    const { realTell } = await import(${JSON.stringify(new URL('../src/recovery.mjs', import.meta.url).href)});
    const [state] = process.argv.slice(1);
    process.env.HOUSESITTER_OURO = state + '/synthetic-missing-program';
    const tell = realTell({ state, home: state, agent: 'synthetic-agent' });
    const results = [];
    for (code of ['ENOENT', 'EACCES', 'ENOEXEC', 1]) results.push(await tell('Synthetic information', {
      informational: true, inboundKey: 'synthetic-incident', logged: 'synthetic information' }));
    console.log(JSON.stringify(results));
  `, state], { encoding: 'utf8', timeout: 15000 });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).map((r) => [r.ok, r.notSent === true]), [
    [false, true], [false, true], [false, true], [false, false],
  ]);
});
