import './setup.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loginStartedAt } from '../src/heartbeat.mjs';
import { run } from '../src/recovery.mjs';
import { pass, readAfterBoot, renderAfterBoot, startsAtLogin } from '../src/after-boot.mjs';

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
    uid: 501, host: 'studio', dirs: [dir, path.join(home, 'none')], managed: async () => false, held: () => held, loginStartedAt: async () => w.login, setupAssistantOpen: async () => setupAssistant,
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
    assert.equal(w.told.length, managed ? 2 : 1);
  }
});

test('it looks twice after a login and never again until the next one', async (t) => {
  const w = mac(t, { 'com.example.a': { plist: { RunAtLoad: true }, print: done(0) }, 'com.example.lost': { plist: { RunAtLoad: true } } });
  let looks = 0;
  const real = w.deps.launchctl;
  w.deps.launchctl = (a) => { if (a[0] === 'print-disabled') looks++; return real(a); };
  for (let m = 0; m <= 120; m += 5) await w.pass(m);
  assert.equal(looks, 2);
  assert.match(w.told[0], /com\.example\.lost: not loaded.*leave it off and add it to launchd_disabled/);
  const r = readAfterBoot(w.state);
  assert.match(renderAfterBoot({ ...r, checked_at: new Date().toISOString() }), /^login jobs: 1 of 2 fine at .*, checked once after the login at /);
  assert.match(renderAfterBoot({ ...r, checked_at: '2025-06-15T12:00:00Z' }), /^login jobs: 1 of 2 fine on Jun 15 at /, 'an old answer says its day');
  w.login += 180 * MIN;
  for (let m = 180; m <= 300; m += 5) await w.pass(m);
  assert.deepEqual([looks, w.told.length], [4, 2]);
});

test('a login that began before the clock was set counts from the boot, so the next one is a new login', async () => {
  const at = (lstart) => loginStartedAt(async (cmd) => ({ stdout: { '/usr/bin/pgrep': '187\n', '/bin/ps': `${lstart}\n`, '/usr/sbin/sysctl': '{ sec = 1798057036, usec = 629430 } Wed Dec 23 12:17:16 2026\n' }[cmd] }));
  assert.equal(await at('Thu Jan  1 12:00:33 1970'), 1798057036000);
  assert.equal(await loginStartedAt(async (cmd) => ({ stdout: { '/usr/bin/pgrep': '187\n', '/bin/ps': 'Thu Jan  1 12:00:33 1970\n' }[cmd] ?? '' })), null, 'no boot time is no answer, not a new login');
  assert.equal(await at('Thu Dec 24 12:18:06 2026'), Date.parse('Thu Dec 24 12:18:06 2026'));
});

test('nothing in Housesitter reads Login Items, which can ask a person for a password', () => {
  const root = path.join(import.meta.dirname, '..');
  const files = ['src', 'bin', 'device'].flatMap((d) => fs.readdirSync(path.join(root, d), { recursive: true, withFileTypes: true })).filter((e) => e.isFile() && /\.(mjs|js|py|sh)$/.test(e.name)).map((e) => path.join(e.parentPath, e.name));
  assert.ok(files.length > 20);
  assert.deepEqual(files.filter((f) => /sfl[t]ool/.test(fs.readFileSync(f, 'utf8'))), []);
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

test('what still is not right is named with its reason', async (t) => {
  const w = mac(t, {
    'com.example.gone': { plist: { RunAtLoad: true }, print: UP },
    'com.example.crash': { plist: { RunAtLoad: true }, print: done(0) },
    'com.example.server': { plist: { KeepAlive: true }, print: UP },
    'com.example.stuck': { plist: { RunAtLoad: true }, print: done(0) },
    'com.example.refused': { plist: { RunAtLoad: true }, print: done(0) },
  });
  Object.assign(w.jobs['com.example.gone'], { print: null });
  Object.assign(w.jobs['com.example.crash'], { print: done(78) });
  Object.assign(w.jobs['com.example.server'], { print: done(1, 9) });
  Object.assign(w.jobs['com.example.stuck'], { print: HELD });
  Object.assign(w.jobs['com.example.refused'], { print: HELD, refuse: 'Input/output error' });
  for (const m of [0, 5, 10, 15]) await w.pass(m);
  assert.equal(w.told.length, 1);
  const text = w.told[0];
  assert.match(text, /com\.example\.gone: not loaded, though launchctl does not have it switched off\. To load it: launchctl bootstrap gui\/501 '.*com\.example\.gone\.plist'/);
  assert.match(text, /com\.example\.crash: its last run exited 78/);
  assert.match(text, /com\.example\.server: it should be running all the time, and is not/);
  assert.match(text, /com\.example\.stuck \(started by Housesitter\): Housesitter asked launchd to start it, and it still has not started/);
  assert.match(text, /com\.example\.refused: launchctl would not start it: Input\/output error/);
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

test('a disk cleaner that is not loaded comes without the command that loads it', async (t) => {
  const label = 'bot.ouro.housesitter.build-sweep';
  const w = mac(t, { [label]: { plist: { RunAtLoad: true } }, 'com.example.lost': { plist: { RunAtLoad: true } } });
  for (let m = 0; m <= 60; m += 5) await w.pass(m);
  const line = (l) => w.told[0].split('\n').find((x) => x.startsWith(`- ${l}`));
  assert.match(line(label), /not loaded.*deletes files, so don't load it unless whoever looks after this Mac wants it/);
  assert.doesNotMatch(line(label), /bootstrap/);
  assert.match(line('com.example.lost'), /bootstrap/);
});
