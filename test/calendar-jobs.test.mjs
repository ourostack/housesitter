import './setup.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { checkCalendarJobs, mostRecentCalendarFire } from '../src/calendar-jobs.mjs';

const NOW = Date.parse('2026-12-22T12:33:45Z');
const MIN = 60000;

function fixture(t, plist = {}, options = {}) {
  const home = path.resolve('test', `.calendar-jobs-${randomUUID()}`);
  const dir = path.join(home, 'Library', 'LaunchAgents');
  const stateDir = path.join(home, 'state');
  fs.mkdirSync(dir, { recursive: true });
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const output = path.join(home, 'output.log');
  const put = (name, p) => fs.writeFileSync(path.join(dir, name), JSON.stringify(p));
  const touch = (at) => { fs.writeFileSync(output, 'output'); fs.utimesSync(output, at / 1000, at / 1000); };
  put('job.plist', { Label: 'com.example.job', StartCalendarInterval: { Minute: 30 }, StandardOutPath: output, ...plist });
  const calls = [];
  let state = options.state ?? 'waiting';
  let disabled = options.disabled ?? '{}';
  let printed = options.printed ?? '\truns = 42\n';
  let kickCode = options.kickCode ?? 0;
  const launchctl = async (args) => {
    calls.push(args);
    if (args[0] === 'print-disabled') return { code: 0, stdout: disabled };
    if (args[0] === 'print') return state === 'unloaded' ? { code: 1 } : { code: 0, stdout: `\tstate = ${state}\n${printed}` };
    if (args[0] === 'kickstart') return { code: kickCode, stderr: 'failed' };
    throw new Error('unexpected launchctl call');
  };
  const plutil = async (args) => {
    try { return { code: 0, stdout: fs.readFileSync(args.at(-1), 'utf8') }; }
    catch (e) { return { code: 1, stderr: e.message }; }
  };
  const check = (more = {}) => checkCalendarJobs({ home, stateDir, uid: 501, now: NOW, launchctl, plutil, ...more });
  const kicks = () => calls.filter(([op]) => op === 'kickstart');
  return { home, dir, output, stateDir, put, touch, calls, check, kicks,
    setState: (v) => { state = v; }, setDisabled: (v) => { disabled = v; },
    setPrinted: (v) => { printed = v; }, setKickCode: (v) => { kickCode = v; } };
}
const last = (rows) => rows.at(-1);

test('calendar finds the latest matching instant in a 26 hour window', () => {
  const d = new Date(NOW);
  assert.equal(mostRecentCalendarFire([{ Minute: d.getMinutes() - 1 }, { Minute: d.getMinutes() }], NOW), Math.floor(NOW / MIN) * MIN);
  assert.equal(mostRecentCalendarFire({ Month: d.getMonth() + 1, Day: d.getDate(), Weekday: d.getDay(), Hour: d.getHours(), Minute: d.getMinutes() }, NOW), Math.floor(NOW / MIN) * MIN);
  assert.equal(mostRecentCalendarFire({ Month: d.getMonth() === 0 ? 2 : 1, Day: 1 }, NOW), null);
  for (const bad of [[], null, { Minute: 60 }, { Weekday: -1 }, { Hour: 1.5 }, { Other: 1 }]) assert.throws(() => mostRecentCalendarFire(bad, NOW));
});

test('DST gaps do not invent fires and repeated hours select the latest actual instant', () => {
  const script = `import { mostRecentCalendarFire as f } from './src/calendar-jobs.mjs';
    console.log(JSON.stringify([
      f({Hour:2,Minute:30}, Date.parse('2026-03-08T07:45:00Z')),
      f({Hour:1,Minute:30}, Date.parse('2026-11-01T06:45:00Z')),
      f({Weekday:7,Hour:1,Minute:30}, Date.parse('2026-11-01T06:45:00Z'))
    ]));`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', env: { ...process.env, TZ: 'America/New_York' } });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), [Date.parse('2026-03-07T07:30:00Z'), Date.parse('2026-11-01T06:30:00Z'), Date.parse('2026-11-01T06:30:00Z')]);
});

test('11:08 Pacific scan distinguishes yesterday from today for daily 06:30 and checks arrays and weekdays', async (t) => {
  const oldTZ = process.env.TZ;
  process.env.TZ = 'America/Los_Angeles';
  t.after(() => { if (oldTZ === undefined) delete process.env.TZ; else process.env.TZ = oldTZ; });
  const now = Date.parse('2026-12-22T11:08:00-08:00'); // Tuesday
  const yesterday = Date.parse('2026-12-21T06:31:00-08:00');
  const today = Date.parse('2026-12-22T06:31:00-08:00');
  const f = fixture(t, {}, { state: 'not running' });
  fs.unlinkSync(path.join(f.dir, 'job.plist'));
  const add = (name, schedule, mtime) => {
    const output = path.join(f.home, `${name}.log`);
    if (mtime !== null) {
      fs.writeFileSync(output, '');
      fs.utimesSync(output, mtime / 1000, mtime / 1000);
    }
    f.put(`${name}.plist`, { Label: `com.example.${name}`, StartCalendarInterval: schedule, ...(mtime === null ? {} : { StandardOutPath: output }) });
  };
  add('yesterday', { Hour: 6, Minute: 30 }, yesterday);
  add('today', { Hour: 6, Minute: 30 }, today);
  add('array', [{ Weekday: 1, Hour: 6, Minute: 30 }, { Weekday: 2, Hour: 6, Minute: 30 }, { Weekday: 2, Hour: 7, Minute: 15 }], yesterday);
  add('wrong-weekday', { Weekday: 3, Hour: 6, Minute: 30 }, yesterday);
  add('outside-window', { Weekday: 1, Hour: 6, Minute: 30 }, yesterday);
  add('no-output', { Hour: 6, Minute: 30 }, null);
  const rows = await f.check({ now });
  const decision = (label) => rows.filter((r) => r.label === `com.example.${label}`).at(-1);
  assert.equal(decision('yesterday').action, 'kicked');
  assert.equal(decision('yesterday').fire_at, '2026-12-22T14:30:00.000Z');
  assert.equal(decision('today').action, 'ok');
  assert.equal(decision('array').action, 'kicked');
  assert.equal(decision('array').fire_at, '2026-12-22T15:15:00.000Z');
  assert.match(decision('wrong-weekday').reason, /no calendar fire within 26 hours/);
  assert.match(decision('outside-window').reason, /no calendar fire within 26 hours/);
  assert.match(decision('no-output').reason, /no timestamped evidence/);
  assert.deepEqual(f.kicks().map((args) => args[1]).sort(), ['gui/501/com.example.array', 'gui/501/com.example.yesterday']);
});

test('old output triggers one kick per calendar fire, persisted before action and logged', async (t) => {
  const f = fixture(t);
  f.touch(NOW - 90 * MIN);
  const r = await f.check();
  assert.deepEqual(r.map((x) => x.action), ['attempting', 'kicked']);
  assert.match(r[1].message, /execution not verified/);
  assert.match(r[1].evidence_source, /not proof/);
  assert.deepEqual(f.kicks(), [['kickstart', 'gui/501/com.example.job']]);
  assert.equal(last(await f.check()).reason, 'already attempted for this fire or evidence');
  assert.equal(last(await f.check({ now: NOW + 60 * MIN })).action, 'kicked');
  assert.equal(f.kicks().length, 2);
  assert.equal(fs.readFileSync(path.join(f.stateDir, 'decisions.jsonl'), 'utf8').trim().split('\n').length, 5);
});

test('daily calendar fire is deferred for two minutes without reserving or kicking', async (t) => {
  const fire = Date.parse('2026-12-22T12:30:00Z');
  const date = new Date(fire);
  const f = fixture(t, { StartCalendarInterval: { Hour: date.getHours(), Minute: date.getMinutes() } });
  f.touch(NOW - 120 * MIN);
  for (const now of [fire, fire + 119999]) {
    const r = last(await f.check({ now }));
    assert.equal(r.action, 'deferred');
    assert.match(r.reason, /120 seconds/);
    assert.equal(fs.existsSync(path.join(f.stateDir, 'state.json')), false);
  }
  assert.equal(f.kicks().length, 0);
  assert.equal(last(await f.check({ now: fire + 120000 })).action, 'kicked');
  assert.equal(f.kicks().length, 1);
  assert.match(fs.readFileSync(path.join(f.stateDir, 'decisions.jsonl'), 'utf8'), /"action":"deferred"/);
});

test('wildcard Minute can catch up at each synchronized minute, once per most-recent fire', async (t) => {
  const fire = Math.floor(NOW / MIN) * MIN;
  const f = fixture(t, { StartCalendarInterval: { Hour: new Date(fire).getHours() } });
  f.touch(fire - 2 * 60 * MIN);
  const kicked = last(await f.check({ now: fire }));
  assert.equal(kicked.action, 'kicked');
  assert.equal(kicked.fire_at, new Date(fire).toISOString());
  assert.equal(last(await f.check({ now: fire + 15000 })).action, 'skipped');
  const next = last(await f.check({ now: fire + MIN }));
  assert.equal(next.action, 'kicked');
  assert.equal(next.fire_at, new Date(fire + MIN).toISOString());
  assert.equal(f.kicks().length, 2);
});

test('every 15 minutes fires on a synchronized 15-minute check without starvation', async (t) => {
  const fire = Date.parse('2026-12-22T12:30:00Z');
  const minute = new Date(fire).getMinutes();
  const schedule = [0, 15, 30, 45].map((gap) => ({ Minute: (minute + gap) % 60 }));
  const f = fixture(t, { StartCalendarInterval: schedule });
  f.touch(fire - 2 * 60 * MIN);
  for (const offset of [0, 15 * MIN, 30 * MIN]) {
    const r = last(await f.check({ now: fire + offset }));
    assert.equal(r.action, 'kicked');
    assert.equal(r.fire_at, new Date(fire + offset).toISOString());
    assert.equal(last(await f.check({ now: fire + offset })).action, 'skipped');
  }
  assert.equal(f.kicks().length, 3);
});

test('fires 16 minutes apart retain the two-minute grace', async (t) => {
  const fire = Date.parse('2026-12-22T12:30:00Z');
  const minute = new Date(fire).getMinutes();
  const f = fixture(t, { StartCalendarInterval: [{ Minute: (minute + 44) % 60 }, { Minute: minute }] });
  f.touch(fire - 2 * 60 * MIN);
  const deferred = last(await f.check({ now: fire }));
  assert.equal(deferred.action, 'deferred');
  assert.equal(deferred.grace_ms, 120000);
  assert.equal(last(await f.check({ now: fire + 120000 })).action, 'kicked');
  assert.equal(f.kicks().length, 1);
});

test('calendar RunAtLoad and non-shell label characters are accepted while ambiguous disabled output fails closed', async (t) => {
  const f = fixture(t, { Label: 'com.example+mail@vendor', RunAtLoad: true });
  f.touch(NOW - 120 * MIN);
  assert.equal(last(await f.check()).action, 'kicked');
  assert.deepEqual(f.kicks()[0], ['kickstart', 'gui/501/com.example+mail@vendor']);
  f.put('job.plist', { Label: 'com.example"quote', StartCalendarInterval: { Minute: 30 }, StandardOutPath: f.output });
  assert.match(last(await f.check()).reason, /cannot reliably parse/);
  f.put('job.plist', { Label: 'com.example/other', StartCalendarInterval: { Minute: 30 }, StandardOutPath: f.output });
  assert.equal(last(await f.check()).action, 'invalid');
  assert.equal(f.kicks().length, 1);
});

test('fresh output or explicit launchctl timestamp is evidence, run counts are not', async (t) => {
  const f = fixture(t);
  f.touch(NOW - 20 * 1000);
  assert.equal(last(await f.check()).action, 'ok');
  fs.unlinkSync(f.output);
  assert.match(last(await f.check()).reason, /no timestamped evidence/);
  f.setPrinted('\truns = 42\n\tlast run = 2026-12-22T12:30:00Z\n');
  assert.equal(last(await f.check()).action, 'ok');
  f.setPrinted('\truns = 42\n\tlast run = 2026-12-22T11:30:00Z\n');
  assert.equal(last(await f.check()).action, 'kicked');
  assert.equal(f.kicks().length, 1);
});

test('interval: only more than twice interval, with no RunAtLoad, once per evidence', async (t) => {
  const f = fixture(t, { StartCalendarInterval: undefined, StartInterval: 3600 });
  f.touch(NOW - 2 * 60 * MIN);
  assert.equal(last(await f.check()).action, 'ok');
  f.touch(NOW - 2 * 60 * MIN - 1000);
  assert.equal(last(await f.check()).action, 'kicked');
  assert.equal(last(await f.check()).action, 'skipped');
  f.touch(NOW - 3 * 60 * MIN);
  assert.equal(last(await f.check()).action, 'skipped');
  f.touch(NOW - 2 * 60 * MIN - 500);
  assert.equal(last(await f.check()).action, 'kicked');
  f.put('job.plist', { Label: 'other', StartInterval: 3600, RunAtLoad: true, StandardOutPath: f.output });
  assert.match(last(await f.check()).reason, /RunAtLoad/);
  assert.equal(f.kicks().length, 2);
});

test('disabled, running, unloaded, unknown and malformed status never cause kicks', async (t) => {
  const f = fixture(t);
  f.touch(NOW - 120 * MIN);
  for (const [disabled, state, expected] of [
    ['{ "com.example.job" => true\n}', 'waiting', 'disabled'],
    ['{\n"com.example.job" => disabled\n}', 'waiting', 'disabled'],
    ['{}', 'running', 'running'],
    ['{}', 'unloaded', 'not loaded'],
    ['{}', 'spawning', 'unrecognized'],
    ['not a dictionary', 'waiting', 'unrecognized'],
  ]) {
    f.setDisabled(disabled); f.setState(state);
    assert.match(last(await f.check()).reason, new RegExp(expected));
  }
  f.setDisabled('{}'); f.setState('waiting'); f.setPrinted('\tpid = 8\n');
  assert.match(last(await f.check()).reason, /pid/);
  assert.equal(f.kicks().length, 0);
});

test('dry run is read-only and reports actionable would-kick without reserving it', async (t) => {
  const f = fixture(t);
  f.touch(NOW - 120 * MIN);
  const rows = await f.check({ dryRun: true });
  assert.equal(last(rows).action, 'would-kick');
  assert.match(last(rows).message, /Inspect with launchctl/);
  assert.equal(fs.existsSync(f.stateDir), false);
  assert.equal(f.kicks().length, 0);
  assert.equal(last(await f.check()).action, 'kicked');
  const before = fs.readFileSync(path.join(f.stateDir, 'decisions.jsonl'), 'utf8');
  await f.check({ dryRun: true });
  assert.equal(fs.readFileSync(path.join(f.stateDir, 'decisions.jsonl'), 'utf8'), before);
});

test('failed kick remains reserved; corrupted state and a crash lock fail closed', async (t) => {
  const f = fixture(t, {}, { kickCode: 1 });
  f.touch(NOW - 120 * MIN);
  assert.equal(last(await f.check()).action, 'kick-failed');
  f.setKickCode(0);
  assert.equal(last(await f.check()).action, 'skipped');
  assert.equal(f.kicks().length, 1);
  fs.writeFileSync(path.join(f.stateDir, 'state.json'), '{');
  assert.match(last(await f.check()).reason, /cannot read state/);
  fs.mkdirSync(path.join(f.stateDir, 'lock'));
  assert.equal(last(await f.check()).action, 'blocked');
  assert.equal(last(await f.check({ dryRun: true })).action, 'blocked');
});

test('concurrent passes cannot kick the same fire', async (t) => {
  const f = fixture(t);
  f.touch(NOW - 120 * MIN);
  let release, entered;
  const started = new Promise((resolve) => { entered = resolve; });
  const wait = new Promise((resolve) => { release = resolve; });
  const plutil = async () => { entered(); await wait; return { code: 0, stdout: fs.readFileSync(path.join(f.dir, 'job.plist'), 'utf8') }; };
  const a = f.check({ plutil });
  await started;
  assert.equal(last(await f.check()).action, 'blocked');
  release();
  assert.equal(last(await a).action, 'kicked');
  assert.equal(f.kicks().length, 1);
});

test('only an empty lock provably older than boot is recovered', async (t) => {
  const f = fixture(t);
  f.touch(NOW - 120 * MIN);
  fs.mkdirSync(f.stateDir, { recursive: true });
  const lock = path.join(f.stateDir, 'lock');
  fs.mkdirSync(lock);
  const created = fs.lstatSync(lock).ctimeMs;
  assert.equal(last(await f.check({ bootTime: null })).action, 'blocked');
  assert.equal(last(await f.check({ bootTime: created - 1000 })).action, 'blocked');
  assert.equal(last(await f.check({ bootTime: NOW + 1000 })).action, 'blocked');
  assert.equal(last(await f.check({ bootTime: created - 1000, dryRun: true })).action, 'blocked');
  assert.equal(fs.existsSync(lock), true);
  await new Promise((resolve) => setTimeout(resolve, 20));
  const boot = Date.now();
  assert.ok(boot > created);
  const rows = await f.check({ bootTime: boot });
  assert.equal(rows[0].action, 'recovered');
  assert.equal(last(rows).action, 'kicked');
  assert.equal(fs.existsSync(lock), false);
  assert.match(fs.readFileSync(path.join(f.stateDir, 'decisions.jsonl'), 'utf8'), /"action":"recovered"/);
});

test('ambiguous and nonempty pre-boot locks remain blocked', async (t) => {
  const f = fixture(t);
  fs.mkdirSync(f.stateDir, { recursive: true });
  const lock = path.join(f.stateDir, 'lock');
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock, 'unexpected'), '');
  const created = fs.lstatSync(lock).ctimeMs;
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(Date.now() > created);
  assert.equal(last(await f.check({ bootTime: Date.now() })).action, 'blocked');
  assert.equal(fs.existsSync(path.join(lock, 'unexpected')), true);
  assert.equal(f.kicks().length, 0);
});

test('a recovered lock remains exclusive to the active same-boot check', async (t) => {
  const f = fixture(t);
  f.touch(NOW - 120 * MIN);
  fs.mkdirSync(f.stateDir, { recursive: true });
  fs.mkdirSync(path.join(f.stateDir, 'lock'));
  await new Promise((resolve) => setTimeout(resolve, 20));
  const boot = Date.now();
  await new Promise((resolve) => setTimeout(resolve, 20));
  let release, entered;
  const started = new Promise((resolve) => { entered = resolve; });
  const wait = new Promise((resolve) => { release = resolve; });
  const plutil = async () => { entered(); await wait; return { code: 0, stdout: fs.readFileSync(path.join(f.dir, 'job.plist'), 'utf8') }; };
  const first = f.check({ bootTime: boot, plutil });
  await started;
  assert.equal(last(await f.check({ bootTime: boot })).action, 'blocked');
  release();
  assert.equal(last(await first).action, 'kicked');
  assert.equal(f.kicks().length, 1);
});

test('invalid jobs, duplicate labels, simultaneous schedules and future output fail closed', async (t) => {
  const f = fixture(t);
  f.touch(NOW + MIN);
  assert.match(last(await f.check()).reason, /unusable mtime/);
  f.put('second.plist', { Label: 'com.example.job', StartInterval: 60 });
  assert.deepEqual((await f.check()).map((r) => r.reason), ['duplicate label', 'duplicate label']);
  f.put('second.plist', { Label: 'other', StartInterval: 60, StartCalendarInterval: {} });
  assert.match(last(await f.check()).reason, /both schedules/);
  f.put('second.plist', { Label: 'other', StartInterval: 0 });
  assert.match(last(await f.check()).reason, /invalid StartInterval/);
  f.put('second.plist', { Label: 'other', StartCalendarInterval: { Hour: 24 } });
  assert.match(last(await f.check()).reason, /invalid StartCalendarInterval/);
  assert.equal(f.kicks().length, 0);
});

test('status and evidence are rechecked immediately before a kick', async (t) => {
  const f = fixture(t);
  f.touch(NOW - 120 * MIN);
  let prints = 0;
  const launchctl = async ([op]) => {
    if (op === 'print-disabled') return { code: 0, stdout: '{}' };
    if (op === 'print') return { code: 0, stdout: `\tstate = ${++prints === 1 ? 'waiting' : 'running'}\n` };
    throw new Error('must not kick');
  };
  assert.match(last(await f.check({ launchctl })).reason, /recheck: running/);
  prints = 0;
  const changed = async ([op]) => {
    if (op === 'print-disabled') return { code: 0, stdout: '{}' };
    if (op === 'print') {
      if (++prints === 2) f.touch(NOW);
      return { code: 0, stdout: '\tstate = waiting\n' };
    }
    throw new Error('must not kick');
  };
  assert.match(last(await f.check({ launchctl: changed })).reason, /evidence changed/);
  assert.equal(fs.existsSync(path.join(f.stateDir, 'state.json')), false);
});

test('plist disabled, failed queries, bad files and absent logs never cause a kick', async (t) => {
  const f = fixture(t, { Disabled: true });
  f.touch(NOW - 120 * MIN);
  assert.equal(last(await f.check()).reason, 'disabled');
  f.put('job.plist', { Label: 'com.example.job', StartInterval: 60 });
  assert.equal(last(await f.check()).action, 'report');
  const bad = async () => ({ code: 1, stderr: 'not available' });
  assert.match(last(await f.check({ launchctl: bad })).reason, /print-disabled failed/);
  assert.equal(last(await f.check({ plutil: bad })).action, 'invalid');
  assert.equal(f.kicks().length, 0);
});

test('calendar boundary and output path precedence are conservative', async (t) => {
  const now = Date.parse('2026-12-22T12:30:00Z');
  const prior = new Date(now - 26 * 60 * MIN);
  const spec = { Month: prior.getMonth() + 1, Day: prior.getDate(), Hour: prior.getHours(), Minute: prior.getMinutes() };
  assert.equal(mostRecentCalendarFire(spec, now), now - 26 * 60 * MIN);
  assert.equal(mostRecentCalendarFire(spec, now + 1), null);
  const f = fixture(t);
  f.touch(NOW - 120 * MIN);
  const err = path.join(f.home, 'err.log');
  fs.writeFileSync(err, '');
  fs.utimesSync(err, NOW / 1000, NOW / 1000);
  f.put('job.plist', { Label: 'com.example.job', StartCalendarInterval: { Minute: 30 }, StandardOutPath: f.output, StandardErrorPath: err });
  assert.equal(last(await f.check()).action, 'ok');
  f.put('job.plist', { Label: 'com.example.job', StartCalendarInterval: { Minute: 30 }, StandardOutPath: 'relative.log' });
  assert.match(last(await f.check()).reason, /absolute path/);
  assert.equal(f.kicks().length, 0);
});
