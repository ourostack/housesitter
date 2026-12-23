import './setup.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { run } from '../src/recovery.mjs';
import { pass, readAfterBoot, renderAfterBoot, startsAtLogin, switchedOffIn } from '../src/after-boot.mjs';

const MIN = 60000;
const LOGIN = Date.parse('2026-12-23T17:00:00Z');
const HELD = '\tstate = not running\n\truns = 0\n\tlast exit code = (never exited)\n\tpended nondemand spawn = speculative\n';
const UP = '\tstate = running\n\tpid = 77\n\truns = 1\n';
const done = (exit, runs = 1) => `\tstate = not running\n\truns = ${runs}\n\tlast exit code = ${exit}\n`;

// A Mac with these jobs: { label: { plist, print, after } }. A kickstart moves a job from `print` to `after`.
function mac(t, jobs, { held = [], disabled = {}, setupAssistant = false } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-after-boot-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, 'LaunchAgents');
  fs.mkdirSync(dir);
  for (const [label, j] of Object.entries(jobs)) fs.writeFileSync(path.join(dir, `${label}.plist`), j.raw ?? JSON.stringify({ Label: label, ...j.plist }));
  const w = { jobs, login: LOGIN, kicks: [], told: [], sendOk: true, state: path.join(home, 'state'), dir };
  w.deps = {
    uid: 501, host: 'studio', dirs: [dir, path.join(home, 'none')], managed: async () => false, switchedOff: async () => null, held: () => held, loginStartedAt: async () => w.login, setupAssistantOpen: async () => setupAssistant,
    plutil: async (a) => ({ code: 0, stdout: fs.readFileSync(a.at(-1), 'utf8') }),
    launchctl: async ([op, target]) => {
      if (op === 'print-disabled') return { code: 0, stdout: `{\n${Object.entries(disabled).map(([l, v]) => `\t"${l}" => ${v}`).join('\n')}\n}` };
      const label = target.split('/').at(-1), j = jobs[label];
      if (op === 'kickstart') { w.kicks.push(label); if (j.refuse) return { code: 5, stderr: j.refuse }; j.print = j.after ?? j.print; return { code: 0 }; }
      if (j.fail) return { code: j.fail, stdout: '' };
      return j.print ? { code: 0, stdout: j.print } : { code: 113, stdout: '' };
    },
  };
  w.pass = (min, more = {}) => pass({ state: w.state, now: LOGIN + min * MIN, deps: w.deps, tell: async (x) => { if (w.sendOk) w.told.push(x); return { ok: w.sendOk }; }, ...more });
  return w;
}

test('a login that never finishes: what it held is started once, and the agent is told once with the cause', async (t) => {
  const w = mac(t, {
    'com.example.server': { plist: { KeepAlive: true }, print: HELD, after: UP },
    'com.example.once': { plist: { RunAtLoad: true }, print: HELD, after: done(0) },
    'com.example.every': { plist: { StartInterval: 60 }, print: HELD.replace('speculative', 'interval'), after: done(0) },
  }, { setupAssistant: true });
  assert.equal((await w.pass(0)).action, 'settling');
  assert.deepEqual(w.kicks, [], 'a login still settling is left alone');
  await w.pass(5);
  assert.deepEqual(w.kicks.sort(), ['com.example.every', 'com.example.once', 'com.example.server']);
  for (const m of [10, 15, 20]) await w.pass(m);
  assert.equal(w.kicks.length, 3);
  assert.equal(w.told.length, 1);
  assert.match(w.told[0], /3 jobs unstarted/);
  assert.match(w.told[0], /macOS had not finished logging in, and launchd said it was holding them\. Setup Assistant was open at the time, which may be why/);
  assert.match(w.told[0], /Nothing is left to do/);
  // The next login has the same trouble: it is a new check.
  w.login += 60 * MIN;
  w.jobs['com.example.once'].print = HELD;
  for (const m of [60, 65, 70]) await w.pass(m);
  assert.deepEqual(w.kicks.slice(3), ['com.example.once']);
  assert.equal(w.told.length, 2);
});

test('management jobs that are not loaded are a problem on a managed Mac, and only information on one that is not', async (t) => {
  for (const managed of [true, false]) {
    const w = mac(t, { 'com.example.mine': { plist: { RunAtLoad: true }, print: done(1) } });
    const shared = path.join(w.dir, '..', 'none');
    fs.mkdirSync(shared);
    fs.writeFileSync(path.join(shared, 'com.example.management.plist'), JSON.stringify({ Label: 'com.example.management', RunAtLoad: true }));
    w.jobs['com.example.management'] = {};
    w.deps.managed = async () => managed;
    for (const m of [0, 5, 10]) await w.pass(m);
    assert.equal(w.told.length, 1);
    assert.match(w.told[0], managed ? /2 jobs that should be running[\s\S]*To load it: launchctl bootstrap gui\/501/ : /1 job that should be running[\s\S]*For information only, leave these as they are: com\.example\.management\./);
    if (!managed) assert.doesNotMatch(w.told[0], /bootstrap/);
    assert.equal(/for information: com\.example\.management/.test(renderAfterBoot(readAfterBoot(w.state))), !managed);
    // With nothing else wrong, there is nothing to say.
    w.jobs['com.example.mine'].print = done(0);
    w.login += 60 * MIN;
    for (const m of [60, 65, 70]) await w.pass(m);
    assert.equal(w.told.length, 1);
  }
});

test('a job switched off in Login Items is left alone, and one that is not is still reported', async (t) => {
  const w = mac(t, { 'com.example.off': { plist: { RunAtLoad: true } }, 'com.example.lost': { plist: { RunAtLoad: true } } });
  const item = (n, label, how) => ` #${n}:\n                 UUID: 00000000-0000-0000-0000-00000000000${n}\n                 Type: legacy agent (0x10008)\n          Disposition: [enabled, ${how}, notified] (0x9)\n                  URL: ${w.dir}/${label}.plist\n           Generation: 4\n\n`;
  const head = (uid) => `========================\n Records for UID ${uid} : 00000000-0000-0000-0000-000000000${uid}\n========================\n\n Items:\n\n`;
  const text = head(501) + item(1, 'com.example.off', 'disallowed') + item(2, 'com.example.lost', 'allowed') + head(502) + item(1, 'com.example.lost', 'disallowed');
  assert.deepEqual([...switchedOffIn(text, 501)], [path.join(w.dir, 'com.example.off.plist')], "another user's switch is not this one's");
  w.deps.switchedOff = async () => switchedOffIn(text, 501);
  for (const m of [0, 5, 10]) await w.pass(m);
  assert.equal(w.told.length, 1);
  assert.match(w.told[0], /com\.example\.lost: not loaded/);
  assert.doesNotMatch(w.told[0], /com\.example\.off/);
});

test("doctor's exit 3 means it found something, so the job is fine; another job's exit 3 is not", async (t) => {
  const w = mac(t, {
    'com.example.doctor': { plist: { RunAtLoad: true, ProgramArguments: ['/opt/bin/ouro-v2', 'doctor', '--json'] }, print: done(3) },
    'com.example.doctor-broken': { plist: { RunAtLoad: true, ProgramArguments: ['/opt/bin/ouro-v2', 'doctor'] }, print: done(1) },
    'com.example.other': { plist: { RunAtLoad: true, ProgramArguments: ['/opt/bin/other', 'doctor'] }, print: done(3) },
  });
  for (const m of [0, 5, 10]) await w.pass(m);
  assert.match(w.told[0], /2 jobs that should be running/);
  assert.doesNotMatch(w.told[0], /com\.example\.doctor:/);
});

test('a login where everything started says nothing', async (t) => {
  const w = mac(t, { 'com.example.server': { plist: { KeepAlive: true }, print: UP }, 'com.example.once': { plist: { RunAtLoad: true }, print: done(0) } });
  for (const m of [0, 5, 10]) await w.pass(m);
  assert.deepEqual([w.kicks, w.told], [[], []]);
  assert.match(renderAfterBoot(readAfterBoot(w.state)), /^login jobs: 2 of 2 fine/);
});

test('a job kept off on purpose is never started, by any of the three ways to keep it off', async (t) => {
  const w = mac(t, {
    'com.example.config': { plist: { RunAtLoad: true }, print: HELD },
    'com.example.launchctl': { plist: { RunAtLoad: true }, print: HELD },
    'com.example.plist': { plist: { RunAtLoad: true, Disabled: true }, print: HELD },
  }, { held: ['com.example.config'], disabled: { 'com.example.launchctl': 'disabled' } });
  for (const m of [0, 5, 10]) await w.pass(m);
  assert.deepEqual([w.kicks, w.told], [[], []]);
});

test('what still is not right is named with its reason; a failure already reported after an earlier login is not news by itself', async (t) => {
  const w = mac(t, {
    'com.example.old': { plist: { RunAtLoad: true }, print: done(10) },
    'com.example.gone': { plist: { RunAtLoad: true }, print: UP },
    'com.example.crash': { plist: { RunAtLoad: true }, print: done(0) },
    'com.example.server': { plist: { KeepAlive: true }, print: UP },
    'com.example.stuck': { plist: { RunAtLoad: true }, print: done(0) },
    'com.example.refused': { plist: { RunAtLoad: true }, print: done(0) },
  });
  for (const m of [0, 5, 10, 15]) await w.pass(m);
  w.told.length = 0;
  w.login += 60 * MIN;
  for (const m of [60, 65, 70]) await w.pass(m);
  assert.deepEqual(w.told, [], 'only the old failure: nothing new');
  w.login += 60 * MIN;
  Object.assign(w.jobs['com.example.gone'], { print: null });
  Object.assign(w.jobs['com.example.crash'], { print: done(78) });
  Object.assign(w.jobs['com.example.server'], { print: done(1, 9) });
  Object.assign(w.jobs['com.example.stuck'], { print: HELD });
  Object.assign(w.jobs['com.example.refused'], { print: HELD, refuse: 'Input/output error' });
  for (const m of [120, 125, 130, 135]) await w.pass(m);
  assert.equal(w.told.length, 1);
  const text = w.told[0];
  assert.match(text, /com\.example\.gone: not loaded, though launchctl does not have it switched off\. To load it: launchctl bootstrap gui\/501 '.*com\.example\.gone\.plist'/);
  assert.match(text, /com\.example\.crash: its last run exited 78/);
  assert.match(text, /com\.example\.server: it should be running all the time, and is not/);
  assert.match(text, /com\.example\.stuck \(started by Housesitter\): Housesitter asked launchd to start it, and it still has not started/);
  assert.match(text, /com\.example\.refused: launchctl would not start it: Input\/output error/);
  assert.match(text, /Reported after an earlier login and still failing, so yours too: com\.example\.old/);
  assert.match(text, /0 of 2 are fine now/);
  assert.match(renderAfterBoot(readAfterBoot(w.state)), /✗ com\.example\.gone: not loaded/);
});

test('an interval job Housesitter started and that then failed is reported, not called fine', async (t) => {
  const w = mac(t, { 'com.example.every': { plist: { StartInterval: 60 }, print: HELD, after: done(78) } });
  for (const m of [0, 5, 10]) await w.pass(m);
  assert.match(w.told[0], /0 of 1 are fine now[^]*com\.example\.every \(started by Housesitter\): its last run exited 78/);
  assert.match(renderAfterBoot(readAfterBoot(w.state)), /✗ com\.example\.every/);
});

test('a job that stumbled at login and is running now is fine', async (t) => {
  const w = mac(t, { 'com.example.net': { plist: { KeepAlive: { SuccessfulExit: false } }, print: `${UP.replace('runs = 1', 'runs = 2')}\tlast exit code = 1\n` } });
  for (const m of [0, 5, 10]) await w.pass(m);
  assert.deepEqual(w.told, []);
});

test('a job launchd is still starting is said to be, given time, and reported only if it stays that way', async (t) => {
  const STARTING = '\tstate = xpcproxy\n\tpid = 1216\n\truns = 1\n\tlast exit code = (never exited)\n';
  const jobs = () => ({ 'com.example.hourly': { plist: { RunAtLoad: true }, print: STARTING }, 'com.example.server': { plist: { KeepAlive: true }, print: STARTING } });
  const w = mac(t, jobs());
  for (const m of [0, 5, 10]) await w.pass(m);
  assert.deepEqual([w.told.length, w.kicks.length], [0, 0], 'it is not started a second time');
  assert.match(renderAfterBoot(readAfterBoot(w.state)), /com\.example\.hourly: launchd is still starting it/);
  for (const j of Object.values(w.jobs)) j.print = UP;
  for (const m of [15, 20, 25, 30]) await w.pass(m);
  assert.equal(w.told.length, 0);
  const stuck = mac(t, jobs());
  for (const m of [0, 5, 10, 15, 20, 25, 30, 35]) await stuck.pass(m);
  assert.equal(stuck.told.length, 1);
  assert.match(stuck.told[0], /com\.example\.server: launchd is still starting it/);
});

test('launchctl not answering is not a job that is gone: it is asked again, and only then reported as unknown', async (t) => {
  const w = mac(t, { 'com.example.a': { plist: { RunAtLoad: true }, print: HELD, after: done(0), fail: 1 } });
  for (const m of [0, 5]) await w.pass(m);
  assert.deepEqual([w.kicks, w.told], [[], []]);
  delete w.jobs['com.example.a'].fail;
  for (const m of [10, 15]) await w.pass(m);
  assert.deepEqual(w.kicks, ['com.example.a'], 'a job it could not see at first is still started');
  assert.match(w.told[0], /it is fine now/);
  w.login += 60 * MIN;
  w.jobs['com.example.a'].fail = 1;
  for (const m of [60, 65, 70, 75, 80, 85, 90, 95]) await w.pass(m);
  assert.equal(w.told.length, 2);
  assert.match(w.told[1], /launchctl did not say how it is/);
  assert.doesNotMatch(w.told[1], /bootstrap/);
});

test('a valid plist JSON cannot hold is still read, and a broken one kept off on purpose is left out', { skip: process.platform !== 'darwin' }, async (t) => {
  const xml = (k) => `<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>com.example.data</string><key>RunAtLoad</key><true/>${k}<key>X</key><data>aGk=</data></dict></plist>`;
  const w = mac(t, { 'com.example.data': { raw: xml(''), print: HELD, after: UP }, 'com.example.broken': { raw: 'nope' }, 'com.example.broken2': { raw: 'nope' } }, { held: ['com.example.broken'], disabled: { 'com.example.broken2': 'disabled' } });
  w.deps.plutil = (a) => run('/usr/bin/plutil', a);
  for (const m of [0, 5, 10]) await w.pass(m);
  assert.deepEqual(w.kicks, ['com.example.data']);
  assert.match(w.told[0], /it is fine now/);
});

test('a failure already reported stays reported while its next try runs; one launchctl could not see is news once it is seen', async (t) => {
  const w = mac(t, { 'com.example.loop': { plist: { RunAtLoad: true, StartInterval: 60 }, print: done(4) }, 'com.example.dark': { plist: { RunAtLoad: true }, fail: 1 } });
  for (const m of [0, 5, 10, 15, 20, 25, 30]) await w.pass(m);
  assert.equal(w.told.length, 1);
  w.jobs['com.example.loop'].print = `${UP}\tlast exit code = 4\n`;
  await w.pass(35);
  w.jobs['com.example.loop'].print = done(4, 3);
  Object.assign(w.jobs['com.example.dark'], { fail: 0, print: done(9) });
  w.login += 60 * MIN;
  for (const m of [60, 65, 70]) await w.pass(m);
  assert.equal(w.told.length, 2);
  assert.match(w.told[1], /- com\.example\.dark: its last run exited 9/);
  assert.match(w.told[1], /still failing, so yours too: com\.example\.loop/);
  w.login += 60 * MIN;
  for (const m of [120, 125, 130]) await w.pass(m);
  assert.equal(w.told.length, 2);
});

test('reporting one job does not forget another that was running again at the time', async (t) => {
  const w = mac(t, { 'com.example.a': { plist: { RunAtLoad: true }, print: done(4) }, 'com.example.b': { plist: { RunAtLoad: true }, print: done(0) } });
  const login = async (h) => { w.login = LOGIN + h * 60 * MIN; for (const m of [0, 5, 10]) await w.pass(h * 60 + m); };
  await login(0);
  Object.assign(w.jobs['com.example.a'], { print: `${UP}\tlast exit code = 4\n` });
  Object.assign(w.jobs['com.example.b'], { print: done(5) });
  await login(1);
  Object.assign(w.jobs['com.example.a'], { print: done(4, 3) });
  await login(2);
  assert.equal(w.told.length, 2);
});

test('a held interval job launchctl did not answer about at first is still started', async (t) => {
  const w = mac(t, { 'com.example.every': { plist: { StartInterval: 60 }, print: HELD, after: done(0), fail: 1 } });
  for (const m of [0, 5]) await w.pass(m);
  delete w.jobs['com.example.every'].fail;
  for (const m of [10, 15]) await w.pass(m);
  assert.deepEqual(w.kicks, ['com.example.every']);
});

test('a message that did not go out is sent again until it does, then never again', async (t) => {
  const w = mac(t, { 'com.example.once': { plist: { RunAtLoad: true }, print: HELD, after: done(0) } });
  w.sendOk = false;
  for (const m of [0, 5, 10, 15]) await w.pass(m);
  assert.equal(readAfterBoot(w.state).unsent, 1);
  w.sendOk = true;
  for (const m of [20, 25]) await w.pass(m);
  assert.equal(w.told.length, 1);
});

test('a check that dies in the middle of its starts never starts the same job twice', async (t) => {
  const w = mac(t, { 'com.example.a': { plist: { RunAtLoad: true }, print: HELD }, 'com.example.b': { plist: { RunAtLoad: true }, print: HELD } });
  await w.pass(0);
  const real = w.deps.launchctl;
  w.deps.launchctl = async (a) => { const r = await real(a); if (a[0] === 'kickstart') throw new Error('killed'); return r; };
  await assert.rejects(w.pass(5));
  w.deps.launchctl = real;
  await w.pass(10);
  assert.deepEqual(w.kicks, ['com.example.a', 'com.example.b']);
});

test('a dry run says what it would start, and starts, writes and sends nothing', async (t) => {
  const w = mac(t, { 'com.example.once': { plist: { RunAtLoad: true }, print: HELD } });
  assert.deepEqual((await w.pass(5, { dryRun: true })).labels, ['com.example.once']);
  assert.deepEqual([w.kicks, w.told, fs.existsSync(w.state)], [[], [], false]);
});

test('only what login itself starts in the desktop session counts', () => {
  const yes = [{ RunAtLoad: true }, { KeepAlive: true }, { KeepAlive: { SuccessfulExit: false } }, { RunAtLoad: true, LimitLoadToSessionType: ['Aqua', 'Background'] }];
  const no = [{}, { StartCalendarInterval: { Minute: 3 } }, { KeepAlive: { PathState: { '/x': true } } }, { KeepAlive: { AfterInitialDemand: true } }, { RunAtLoad: true, LimitLoadToSessionType: 'LoginWindow' }, { KeepAlive: false }];
  assert.deepEqual([yes.every(startsAtLogin), no.some(startsAtLogin)], [true, false]);
});
