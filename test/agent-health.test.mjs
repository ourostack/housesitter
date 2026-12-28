// Do Housesitter's own launchd jobs run? Judged from launchd's record alone, with a fake launchctl and a temp home.
import './setup.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { checkAgents, EVERY_MS, FLEET_LIMIT_MS, judgeAgent, parseAgent, pass, renderAgents } from '../src/agent-health.mjs';
import { agentPlist } from '../src/recovery.mjs';

const print = ({ state = 'not running', runs = 3, exit = '0', pid = null }) => `gui/501/x = {\n\tstate = ${state}\n\truns = ${runs}\n${pid ? `\tpid = ${pid}\n` : ''}${exit == null ? '\tlast terminating signal = Killed: 9\n' : `\tlast exit code = ${exit}\n`}\tspawn = {\n\t\tstate = running\n\t}\n}`;
const judge = (p, more = {}) => judgeAgent({ label: 'x', a: parseAgent(print(p)), ...more });

test('launchd\'s own record decides: loaded, started and exited 0, or running when it should always run', () => {
  assert.equal(judge({}).state, 'ok');
  assert.equal(judge({ state: 'running', pid: 9, exit: '(never exited)' }, { keepAlive: true }).why, 'running (pid 9)');
  assert.equal(judge({ exit: '1' }).why, 'its last run exited 1');
  assert.equal(judge({ state: 'running', pid: 9, exit: '1' }).state, 'failing', 'the job doing the check still shows its own last run');
  assert.equal(judge({ exit: null }).why, 'its last run was stopped by a signal');
  assert.equal(judge({ runs: 0, exit: '(never exited)' }).why, 'loaded, but it did not start');
  assert.equal(judge({}, { keepAlive: true }).state, 'failing');
  assert.equal(judgeAgent({ label: 'x', a: { loaded: false } }).why, 'not loaded');
  assert.equal(judgeAgent({ label: 'x', held: true, a: { loaded: false } }).state, 'off');
});

test('the jobs checked are the ones installed on this Mac, and one switched off on purpose is shown, not failed', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, 'Library', 'LaunchAgents');
  fs.mkdirSync(dir, { recursive: true });
  const put = (n, more) => fs.writeFileSync(path.join(dir, `${n}.plist`), agentPlist({ label: n, program: ['x'], log: '/dev/null', ...more }));
  put('bot.ouro.housesitter.heartbeat'); put('bot.ouro.housesitter.keep-awake', { keepAlive: true }); put('bot.ouro.housesitter.copilot-resume'); put('bot.ouro.housesitter.load-shed'); put('com.example.other');
  const launchctl = async ([verb, target]) => {
    if (verb === 'print-disabled') return { code: 0, stdout: '\t"bot.ouro.housesitter.copilot-resume" => disabled\n\t"bot.ouro.housesitter.heartbeat" => enabled\n' };
    return target.endsWith('heartbeat') ? { code: 0, stdout: print({}) } : { code: 113, stdout: '' };
  };
  const agents = await checkAgents({ home, uid: 501, launchctl, held: ['bot.ouro.housesitter.load-shed'] });
  assert.deepEqual(agents.map((a) => [a.label.split('.').at(-1), a.state]), [['copilot-resume', 'off'], ['heartbeat', 'ok'], ['keep-awake', 'failing'], ['load-shed', 'off']]);
  assert.match(renderAgents(agents), /jobs: 1 of 2 healthy; switched off: copilot-resume \(launchctl\), load-shed \(config\)\n  ✗ keep-awake: not loaded/);
});

test('a Mac that updates Housesitter by itself fails the check without Shepherd, unless that is off on purpose; another computer is not asked', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, 'Library', 'LaunchAgents');
  fs.mkdirSync(dir, { recursive: true });
  const put = (n) => fs.writeFileSync(path.join(dir, `${n}.plist`), agentPlist({ label: n, program: ['x'], log: '/dev/null' }));
  const check = async (held, disabled = '', running = false) => (await checkAgents({ home, uid: 501, held, launchctl: async ([verb, target]) => (verb === 'print-disabled' ? { code: 0, stdout: disabled } : target.endsWith('.shepherd') && !running ? { code: 113, stdout: '' } : { code: 0, stdout: print({}) }) })).filter((a) => a.label === 'bot.ouro.shepherd').map((a) => [a.state, a.why]);
  put('bot.ouro.housesitter.heartbeat');
  assert.deepEqual(await check([]), []);
  put('bot.ouro.housesitter.deploy-housesitter');
  assert.deepEqual(await check([]), [['failing', 'not installed']]);
  assert.deepEqual(await check(['bot.ouro.shepherd']), [['off', 'config']]);
  assert.deepEqual(await check([], '\t"bot.ouro.shepherd" => disabled\n'), [['off', 'launchctl']]);
  assert.equal((await check([], '', true))[0][1] === 'not installed', false, 'one that is loaded from another file is not missing');
  put('bot.ouro.shepherd');
  assert.deepEqual(await check([], '', true), [['ok', 'its last run exited 0']]);
});

test('Shepherd being added is not told, and does not count as the first of two failures', async (t) => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-adding-')); t.after(() => fs.rmSync(state, { recursive: true, force: true }));
  const told = [], gone = { label: 'bot.ouro.shepherd', state: 'failing', why: 'not installed', runs: null, missing: true }, adding = { ...gone, no_answer: true };
  const counts = [];
  for (const [i, a] of [adding, adding, gone, gone].entries()) { await pass({ state, now: i * EVERY_MS + 1e12, check: async () => [a], tell: async (text) => { told.push(text); return { ok: true }; } }); counts.push(told.length); }
  assert.deepEqual(counts, [0, 0, 0, 1]);
  assert.match(told[0], /housesitter doctor says how to add it/);

  const other = { label: 'bot.ouro.housesitter.hold', state: 'failing', why: 'not loaded', runs: null };
  for (const [i, a] of [gone, gone, adding, adding, gone, gone].entries()) { await pass({ state, now: (i + 9) * EVERY_MS + 1e12, check: async () => [a, other], tell: async (text) => { told.push(text); return { ok: true }; } }); }
  assert.equal(told.length, 2, 'both told once, whatever the hourly run is doing');
});

test('one failed run in the middle of a long rate limit is not told, nor is the limit told again', async (t) => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-rate-')); t.after(() => fs.rmSync(state, { recursive: true, force: true }));
  const told = []; const label = 'bot.ouro.housesitter.fleet-run'; let runs = 0;
  const limit = { label, state: 'failing', kind: 'rate-limit', why: "GitHub's rate limit has prevented fleet reads" };
  const exit = { label, state: 'failing', why: 'its last run exited 1', bad_run: true };
  for (const [i, a] of [limit, limit, exit, limit, exit, limit, limit].entries()) await pass({ state, now: i * EVERY_MS + 1e12, check: async () => [{ ...a, runs: ++runs }], tell: async (text) => { told.push(text); return { ok: true }; } });
  assert.equal(told.length, 1); assert.match(told[0], /rate limit/);
});

test('a sustained fleet rate limit is reported and clears after reading resumes', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-rate-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const launchDir = path.join(home, 'Library', 'LaunchAgents');
  const config = path.join(home, 'config.json');
  const limit = path.join(home, 'fleet-run-rate-limit.json');
  const label = 'bot.ouro.housesitter.fleet-run';
  fs.mkdirSync(launchDir, { recursive: true });
  fs.writeFileSync(path.join(launchDir, `${label}.plist`), agentPlist({ label, program: ['x'], log: '/dev/null' }));
  const start = Date.parse('2026-12-21T12:00:00Z');
  fs.writeFileSync(limit, JSON.stringify({ since: start, retry_at: start + 3600000 }));
  const launchctl = async ([verb]) => ({ code: 0, stdout: verb === 'print-disabled' ? '' : print({}) });
  const check = (now) => checkAgents({ home, config, uid: 501, launchctl, held: [], now });
  assert.equal((await check(start + FLEET_LIMIT_MS - 1))[0].state, 'ok');
  assert.match((await check(start + FLEET_LIMIT_MS))[0].why, /GitHub's rate limit has prevented fleet reads/);
  const told = [];
  const report = async (now) => pass({ state: home, now, check: () => check(now), tell: async (text) => { told.push(text); return { ok: true }; } });
  await report(start + FLEET_LIMIT_MS);
  await report(start + FLEET_LIMIT_MS + EVERY_MS);
  assert.match(told[0], /GitHub's rate limit/);
  assert.doesNotMatch(told[0], /sign.in/);
  fs.rmSync(limit);
  await report(start + FLEET_LIMIT_MS + 2 * EVERY_MS);
  assert.match(told[1], /healthy again/);
});

test('a failure is told once, on the second check that finds it, and again when every job runs', async (t) => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-'));
  t.after(() => fs.rmSync(state, { recursive: true, force: true }));
  const told = [];
  let bad = true, up = false, now = Date.parse('2026-12-21T12:00:00Z');
  const step = () => { now += EVERY_MS; return pass({ state, now, check: async () => [bad ? { label: 'a', state: 'failing', why: 'not loaded' } : { label: 'a', state: 'ok', why: 'x' }], tell: async (m) => { told.push(m); return { ok: up }; } }); };
  await step(); assert.equal(told.length, 0);
  await step(); assert.equal(told.length, 1);
  up = true;
  await step(); assert.equal(told.length, 2, 'a message that did not arrive is tried again');
  await step(); assert.equal(told.length, 2);
  assert.equal(await pass({ state, now: now + 30000, tell: null, check: null }), null, 'not due yet');
  bad = false;
  await step(); assert.match(told[2], /healthy again/);
  await step(); assert.equal(told.length, 3);
});

test('one bad run seen twice is one stumble: it is told when the next run goes bad too', async (t) => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-'));
  t.after(() => fs.rmSync(state, { recursive: true, force: true }));
  const told = [];
  let runs = 4, now = Date.parse('2026-12-21T12:00:00Z');
  const step = () => { now += EVERY_MS; return pass({ state, now, check: async () => [judgeAgent({ label: 'hold', a: { loaded: true, runs, exit: 1 } })], tell: async (m) => { told.push(m); return { ok: true }; } }); };
  await step(); await step(); await step();
  assert.equal(told.length, 0);
  runs = 5; await step();
  assert.match(told[0], /hold: its last run exited 1/);
});

test('a job whose runs fail is named with the line it failed on, and only from that run', async (t) => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-'));
  t.after(() => fs.rmSync(state, { recursive: true, force: true }));
  const log = path.join(state, 'hold.log');
  const alarm = async (text) => {
    fs.rmSync(path.join(state, 'agents.json'), { force: true });
    fs.writeFileSync(log, text);
    let now = Date.parse('2026-12-21T12:00:00Z'), runs = 0, told;
    for (let i = 0; i < 2; i++) await pass({ state, now: now += EVERY_MS, check: async () => [{ ...judgeAgent({ label: 'hold', a: { loaded: true, runs: ++runs, exit: 1 } }), log }], tell: async (m) => { told = m; return { ok: true }; } });
    return told;
  };
  const end = 'housesitter: launchctl would not turn some jobs off: see the rows above\n';
  assert.match(await alarm(`✗ com.example.old: gone\n${end}com.example.a: unload it\n✗ com.example.b: still loaded\n${end}`), /hold: its last run exited 1: com\.example\.b: still loaded \(its log: /);
  assert.match(await alarm(`✗ com.example.old: gone\n${end}com.example.a: unload it\n`), /hold: its last run exited 1 \(its log: /);
});

test('the agent is not sent to load a disk cleaner somebody may have unloaded to keep files', async (t) => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-'));
  t.after(() => fs.rmSync(state, { recursive: true, force: true }));
  for (const [label, warned] of [['bot.ouro.housesitter.build-sweep', true], ['bot.ouro.housesitter.disk-prune', true], ['bot.ouro.housesitter.heartbeat', false]]) {
    const told = [];
    let now = Date.parse('2026-12-21T12:00:00Z');
    fs.rmSync(path.join(state, 'agents.json'), { force: true });
    for (let i = 0; i < 2; i++) { now += EVERY_MS; await pass({ state, now, check: async () => [judgeAgent({ label, a: { loaded: false } })], tell: async (m) => { told.push(m); return { ok: true }; } }); }
    assert.equal(told.length, 1);
    assert.equal(/don't load one again unless whoever looks after this Mac wants it/.test(told[0]), warned, label);
  }
});
