// A held job is disabled and unloaded, except a verified stopped Apple job that SIP refuses to unload.
// launchctl and kill are fakes; no Mac is touched.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { acted, holdDisabled, renderHold, WONT_STOP_MS } from '../src/hold.mjs';
import { judgeAgent, parseAgent } from '../src/agent-health.mjs';
import { heldOn } from '../src/memory-box-kvm.mjs';
import { WATCH } from '../src/memory.mjs';

const UID = 501;
const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'housesitter.mjs');

// Disabling prevents a later load, but only bootout removes a timer that's already loaded.
// `jobs` are in the desktop session's domain (gui) and `userJobs` in the user's. As on a real Mac, both share one disabled list.
function fakeLaunchctl({ disabledList, jobs, userJobs = {}, refuse, stayLoaded, printError }) {
  const calls = [];
  const run = (file, args) => {
    assert.equal(file, '/bin/launchctl');
    assert.equal(args.length, 2);
    calls.push(args.join(' '));
    if (args[0] === 'print-disabled') {
      assert.ok([`gui/${UID}`, `user/${UID}`].includes(args[1]), args[1]);
      const body = Object.entries(disabledList).map(([l, d]) => `\t"${l}" => ${d}`).join('\n');
      return { status: 0, stdout: `disabled services = {\n${body}\n}\n`, stderr: '' };
    }
    const label = args[1].split('/').pop();
    assert.ok([`gui/${UID}/${label}`, `user/${UID}/${label}`].includes(args[1]), args[1]);
    const loaded = args[1].startsWith('user/') ? userJobs : jobs;
    if (args[0] === 'disable') {
      disabledList[label] = 'disabled';
      return { status: 0 };
    }
    if (args[0] === 'bootout') {
      if (refuse === label || (Array.isArray(refuse) && refuse.includes(label))) return { status: 5, stderr: 'Boot-out failed: 150: Operation not permitted while System Integrity Protection is engaged' };
      if (stayLoaded !== label) delete loaded[label];
      return { status: 0 };
    }
    if (args[0] === 'print') {
      if (printError) return printError;
      return loaded[label] ? { status: 0, stdout: `${args[1]} = {\n${loaded[label]}\n}\n` } : { status: 113 };
    }
    throw new Error(`unexpected launchctl ${args.join(' ')}`);
  };
  return { calls, run };
}

const running = (pid) => `\tstate = running\n\tpid = ${pid}`;
const stopped = '\tstate = not running';
// As macOS prints an Apple agent: work the system schedules, in nested blocks that open with "=> {", some with a state of their own.
const scheduled = `\tevent triggers = {
\t\tcom.apple.example.maintenance => {
\t\t\tkeepalive = 0
\t\t\tstream = com.apple.bg.system.task
\t\t\tdescriptor = {
\t\t\t\t"NonRepeatingTask" => {
\t\t\t\t\t"ScheduleAfter" => 10
\t\t\t\t}
\t\t\t}
\t\t}
\t}
\tevent channels = {
\t\t"com.apple.example.channel" = {
\t\t\tstate = active
\t\t}
\t}
\tjob state = running`;
const idle = '\tstate = not running\n\trun interval = 15 seconds';
const timer = 'com.example.timer';

function cli(args, launchd, { label = timer, labels = [label], stopOnSignal = false } = {}) {
  const config = path.join(os.tmpdir(), 'hold.json');
  fs.writeFileSync(config, JSON.stringify({ launchd_disabled: launchd && labels }));
  const loader = `
    import assert from 'node:assert/strict';
    import childProcess from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    const UID = ${UID};
    const launchd = ${JSON.stringify(launchd || {})};
    process.getuid = () => UID;
    process.kill = (pid) => {
      if (!${stopOnSignal}) assert.fail('unexpected signal');
      assert.equal(pid, 77);
      launchd.jobs[${JSON.stringify(label)}] = ${JSON.stringify(`${stopped}\n${scheduled}`)};
    };
    const real = childProcess.spawnSync, fake = (${fakeLaunchctl})(launchd).run;
    childProcess.spawnSync = (file, ...rest) => (file === '/usr/bin/pgrep' ? real : fake)(file, ...rest); // it only reads
    syncBuiltinESMExports();
  `;
  return spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(loader)}`, BIN, 'hold', ...args],
    { encoding: 'utf8', env: { ...process.env, HOUSESITTER_CONFIG: config } });
}

test('quiet hold reports a verified stopped Apple job and deploy sees a successful run', () => {
  const label = 'com.apple.mediaanalysisd';
  const launchd = { disabledList: { [label]: true }, jobs: { [label]: `${running(77)}\n${scheduled}` }, refuse: label };
  const opts = { label, stopOnSignal: true };
  const result = cli(['--quiet'], launchd, opts);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /disabled and stopped \(pid 77\), but still loaded/);
  const json = cli(['--quiet', '--json'], launchd, opts);
  assert.equal(json.status, 0, json.stderr);
  const parsed = JSON.parse(json.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.rows[0].still_loaded, true);
  assert.equal(parsed.rows[0].unloaded, false);
  const health = judgeAgent({ label: 'bot.ouro.housesitter.hold', a: parseAgent(`\tstate = not running\n\truns = 1\n\tlast exit code = ${result.status}\n`) });
  assert.equal(health.state, 'ok');
});

test("the memory job stays loaded until its press through the KVM is over", () => {
  const launchd = { disabledList: {}, jobs: { [WATCH]: stopped } }, hold = () => cli(['--quiet'], launchd, { label: WATCH });
  const press = heldOn().write({ at: 1, downs: 1 });
  const waits = hold();
  assert.equal(waits.status, 0, waits.stderr);
  assert.match(waits.stdout, /memory: left on for now, because its press through the KVM is not over/);
  assert.doesNotMatch(waits.stdout, /unload it/);
  heldOn().clear(press);
  assert.match(hold().stdout, /memory: .*unload it/);
});

test('an attempt of the memory job that has not pressed yet keeps it loaded too, and one of another process does not', async () => {
  const program = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hs-hold-')), 'memory-box-kvm.mjs');
  fs.writeFileSync(program, "console.log('runs'); setTimeout(() => {}, 60000);");
  const attempt = spawn(process.execPath, [program, 'studio', '7'], { stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    await once(attempt.stdout, 'data');
    const hold = (pid) => cli(['--quiet'], { disabledList: {}, jobs: { [WATCH]: running(pid) } }, { label: WATCH }).stdout;
    assert.match(hold(process.pid), /left on for now, because its press through the KVM is not over/);
    assert.match(hold(attempt.pid), /unload it/);
  } finally { attempt.kill(); }
});

test('a memory job that is not loaded is disabled at once, whatever press is on file, and one that cannot be looked at is an error', () => {
  const wait = () => 'it still lets go';
  const fake = fakeLaunchctl({ disabledList: {}, jobs: {} }), hold = () => holdDisabled([WATCH], { wait, uid: UID, run: fake.run });
  const [first, second] = [hold(), hold()];
  assert.deepEqual([first[0].disabled_again, second[0].disabled_again], [true, false]);
  assert.doesNotMatch(renderHold(first) + renderHold(second), /left on|lets go/);
  const loaded = fakeLaunchctl({ disabledList: {}, jobs: {}, userJobs: { [WATCH]: running(77) } });
  assert.equal(holdDisabled([WATCH], { wait, uid: UID, run: loaded.run })[0].waits, 'it still lets go');
  const unread = fakeLaunchctl({ disabledList: {}, jobs: { [WATCH]: stopped }, printError: { status: 1, stderr: 'no answer' } });
  assert.match(holdDisabled([WATCH], { wait, uid: UID, run: unread.run })[0].error, /no answer/);
  assert.ok(!unread.calls.some((c) => c.startsWith('bootout')));
});

test('a refused Apple job must be seen stopped, and stay disabled', () => {
  const apple = 'com.apple.mediaanalysisd';
  for (const [name, before, after, label, disabledAfter, stopFails] of [
    ['started again', running(77), running(78), apple, true, false],
    ['unknown state', running(77), '\tstate = xpcproxy', apple, true, false],
    ['stopped with pid', running(77), `${idle}\n\tpid = 77`, apple, true, false],
    ['malformed pid', running(77), `${idle}\n\tpid = unknown`, apple, true, false],
    ['missing pid', '\tstate = running', '\tstate = running', apple, true, false],
    ['non-Apple', running(77), stopped, 'com.example.agent', true, false],
    ['Apple prefix boundary', running(77), stopped, 'com.applejunk.agent', true, false],
    ['disable lost', running(77), stopped, apple, false, false],
    ['failed signal', running(77), running(77), apple, true, true],
  ]) {
    const disabledList = { [label]: true };
    const jobs = { [label]: before };
    const lc = fakeLaunchctl({ disabledList, jobs, refuse: label });
    const run = (file, args) => {
      if (args[0] === 'bootout' && !before.includes('pid = 77')) jobs[label] = after;
      return lc.run(file, args);
    };
    const rows = holdDisabled([label], { uid: UID, run, sleep: () => {}, kill: () => {
      if (stopFails) throw new Error('denied');
      jobs[label] = after;
      disabledList[label] = disabledAfter;
    } });
    assert.ok(rows[0].error, name);
    assert.notEqual(rows[0].still_loaded, true, name);
    if (name === 'started again') assert.match(rows[0].error, /still running as pid 78 after 5 seconds; sent SIGTERM to pid 77/);
  }
});

test('an Apple job slow to stop is no failure; the same process still there on the next hourly run is', () => {
  const apple = 'com.apple.mediaanalysisd';
  const HOUR = 60 * 60000;
  const jobs = { [apple]: running(77) };
  const lc = fakeLaunchctl({ disabledList: { [apple]: true }, jobs, refuse: apple });
  let asked = {};
  const at = (now, opts = {}) => {
    asked = JSON.parse(JSON.stringify(asked)); // kept in a file between runs
    return holdDisabled([apple], { uid: UID, run: lc.run, kill: () => {}, asked, now, sleep: () => {}, ...opts })[0];
  };

  const slow = at(0);
  assert.deepEqual([slow.error, slow.stopping, slow.stopped, slow.still_loaded, slow.unloaded], [undefined, true, false, true, false]);
  assert.match(renderHold([slow]), /told to stop \(pid 77\), but still running 5 seconds later/);
  assert.equal(acted([slow]).length, 1, 'said even with --quiet');
  jobs[apple] = stopped; // 40 seconds in, long after hold has gone
  assert.equal(at(HOUR).error, undefined);
  assert.deepEqual(asked, {}, 'a job seen stopped is forgotten');

  jobs[apple] = running(77);
  assert.equal(at(2 * HOUR).stopping, true);
  assert.equal(at(2 * HOUR + 60000).stopping, true, 'a deploy runs hold again at once');
  at(2 * HOUR + WONT_STOP_MS, { dry: true });
  const noAnswer = (file, args) => (args[0] === 'print' ? { status: 1, stderr: 'timed out' } : lc.run(file, args));
  assert.ok(at(2 * HOUR + WONT_STOP_MS, { run: noAnswer }).error);
  const stuck = at(3 * HOUR);
  assert.match(stuck.error, /still running as pid 77 60 minutes after hold first told it to stop; sent SIGTERM to pid 77\. Check with/);
  assert.equal(stuck.stopping, undefined);
  assert.match(renderHold([stuck, { label: 'com.apple.geod', still_loaded: true }]), /^com\.apple\.geod: .+\n✗ com\.apple\.mediaanalysisd: /, 'the failure is the last line');
  assert.ok(at(4 * HOUR).error, 'and it keeps failing until it stops');

  jobs[apple] = running(78);
  assert.equal(at(5 * HOUR).error, undefined, 'another process gets its own time to stop');
});

test('print output cut short cannot show that an Apple job stopped', () => {
  const apple = 'com.apple.mediaanalysisd';
  const lc = fakeLaunchctl({ disabledList: { [apple]: true }, jobs: { [apple]: running(77) }, refuse: apple });
  let printed = 0;
  const run = (file, args) => args[0] === 'print' && ++printed > 1
    ? { status: 0, stdout: `gui/${UID}/${apple} = {\n\tstate = not running\n` }
    : lc.run(file, args);
  const rows = holdDisabled([apple], { uid: UID, run, kill: assert.fail });
  assert.match(rows[0].error, /stop not verified/);
});

test('a refused Apple stop may finish after a retry, but a failed verification remains an error', () => {
  const apple = 'com.apple.mediaanalysisd';
  for (const failCheck of [false, true]) {
    const jobs = { [apple]: running(77) };
    const lc = fakeLaunchctl({ disabledList: { [apple]: true }, jobs, refuse: apple });
    let checks = 0;
    const run = (file, args) => {
      if (args[0] === 'print' && lc.calls.some((c) => c.startsWith('bootout ')) && ++checks === 2) {
        if (failCheck) return { status: 1, stderr: 'denied' };
        jobs[apple] = stopped;
      }
      return lc.run(file, args);
    };
    const rows = holdDisabled([apple], { uid: UID, run, kill: () => {}, sleep: () => {} });
    if (failCheck) assert.match(rows[0].error, /print.*denied/);
    else {
      assert.equal(rows[0].error, undefined);
      assert.equal(rows[0].still_loaded, true);
      assert.match(renderHold(rows), /disabled and stopped \(pid 77\), but still loaded.*can start again/);
    }
  }
});

test('an Apple job that had come back on, or is gone once stopped, is reported as it is', () => {
  const apple = 'com.apple.mediaanalysisd';
  for (const gone of [false, true]) {
    const jobs = { [apple]: running(77) };
    const lc = fakeLaunchctl({ disabledList: {}, jobs, refuse: apple });
    const rows = holdDisabled([apple], { uid: UID, run: lc.run, sleep: () => {}, kill: () => { if (gone) delete jobs[apple]; else jobs[apple] = stopped; } });
    assert.equal(rows[0].error, undefined);
    assert.deepEqual([rows[0].unloaded, rows[0].still_loaded], [gone, !gone]);
    assert.match(renderHold(rows), gone ? /disable it again.*unload it.*stop it \(pid 77\)/ : /disabled again \(it had come back on\) and stopped/);
  }
});

test('an Apple job that ends by itself while hold works on it is held, not a failure', () => {
  const apple = 'com.apple.mediaanalysisd', gone = Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
  const jobs = { [apple]: running(77) };
  const lc = fakeLaunchctl({ disabledList: { [apple]: true }, jobs, refuse: apple });
  const first = holdDisabled([apple], { uid: UID, run: lc.run, sleep: () => {}, kill: () => { jobs[apple] = stopped; throw gone; } })[0];
  assert.deepEqual([first.error, first.still_loaded, first.stopped, first.pid], [undefined, true, false, null], 'before the signal');
  jobs[apple] = running(78);
  const run = (file, args) => { const out = lc.run(file, args); if (args[0] === 'bootout') delete jobs[apple]; return out; };
  const second = holdDisabled([apple], { uid: UID, run, kill: assert.fail })[0];
  assert.deepEqual([second.error, second.unloaded, second.still_loaded], [undefined, true, false], 'right after the refusal');
});

test('an Apple job already off is no news to the hourly run, and a person who asks still hears it is loaded', () => {
  const label = 'com.apple.mediaanalysisd', launchd = { disabledList: { [label]: true }, jobs: { [label]: stopped }, refuse: label };
  const hourly = cli(['--quiet'], launchd, { label });
  assert.deepEqual([hourly.status, hourly.stdout], [0, ''], hourly.stderr);
  assert.match(cli(['--why', 'test'], launchd, { label }).stdout, /disabled and not running, but still loaded/);
  assert.match(cli(['--dry-run'], launchd, { label }).stdout, /would try to unload it \(macOS may refuse\)/);
});

test('an unrelated Apple bootout error remains a failure after the job stops', () => {
  const apple = 'com.apple.mediaanalysisd';
  const jobs = { [apple]: running(77) };
  const lc = fakeLaunchctl({ disabledList: { [apple]: true }, jobs });
  const run = (file, args) => args[0] === 'bootout'
    ? { status: 1, stderr: 'unexpected failure' } : lc.run(file, args);
  const rows = holdDisabled([apple], { uid: UID, run, sleep: () => {}, kill: () => { jobs[apple] = stopped; } });
  assert.match(rows[0].error, /unexpected failure.*still loaded/);
});

test('a stopped Apple job is still checked and reported on a later hold', () => {
  const apple = 'com.apple.mediaanalysisd';
  const lc = fakeLaunchctl({ disabledList: { [apple]: true }, jobs: { [apple]: stopped }, refuse: apple });
  const rows = holdDisabled([apple], { uid: UID, run: lc.run, kill: assert.fail });
  assert.equal(rows[0].error, undefined);
  assert.equal(rows[0].still_loaded, true);
  assert.match(renderHold(rows), /disabled and not running, but still loaded/);
  assert.ok(lc.calls.includes(`bootout gui/${UID}/${apple}`));
});

test('a stopped Apple job is not accepted if its disabled state cannot be rechecked', () => {
  const apple = 'com.apple.mediaanalysisd';
  const lc = fakeLaunchctl({ disabledList: { [apple]: true }, jobs: { [apple]: stopped }, refuse: apple });
  let checks = 0;
  const run = (file, args) => args[0] === 'print-disabled' && ++checks === 2
    ? { status: 1, stderr: 'denied' } : lc.run(file, args);
  const rows = holdDisabled([apple], { uid: UID, run, kill: assert.fail });
  assert.match(rows[0].error, /print-disabled.*denied/);
  assert.doesNotMatch(rows[0].error, /sent SIGTERM/);
  assert.equal(rows[0].still_loaded, undefined);
});

test('quiet and JSON still fail when another held job fails', () => {
  const apple = 'com.apple.mediaanalysisd';
  const launchd = { disabledList: { [apple]: true, [timer]: true },
    jobs: { [apple]: running(77), [timer]: idle }, refuse: [apple, timer] };
  const opts = { label: apple, labels: [apple, timer], stopOnSignal: true };
  const result = cli(['--quiet'], launchd, opts);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /com\.apple\.mediaanalysisd: disabled and stopped \(pid 77\), but still loaded/);
  assert.match(result.stdout, /com\.example\.timer: .*still loaded/);
  const json = cli(['--quiet', '--json'], launchd, opts);
  assert.equal(json.status, 1);
  assert.equal(JSON.parse(json.stdout).ok, false);
  const a = parseAgent(`\tstate = not running\n\truns = 1\n\tlast exit code = ${result.status}\n`);
  assert.equal(judgeAgent({ label: 'bot.ouro.housesitter.hold', a }).state, 'failing');
});

test('a job in the user domain is held there, and is off only when neither domain has it', () => {
  const label = 'com.apple.geod', off = { [label]: 'disabled' };
  const hold = (o, opts = {}) => {
    const lc = fakeLaunchctl({ disabledList: { ...off }, jobs: {}, ...o }), killed = [];
    const [row] = holdDisabled([label], { uid: UID, run: lc.run, sleep: () => {}, kill: (pid) => { killed.push(pid); o.onKill?.(); }, ...opts });
    return { ...row, killed, calls: lc.calls, text: renderHold([row]) };
  };
  const alone = hold({ userJobs: { [label]: running(77) } });
  assert.deepEqual([alone.error, alone.unloaded, alone.stopped, alone.pid], [undefined, true, true, 77]);
  assert.ok(alone.calls.includes(`bootout user/${UID}/${label}`) && !alone.calls.includes(`bootout gui/${UID}/${label}`));

  const both = hold({ jobs: { [label]: running(76) }, userJobs: { [label]: running(77) } });
  assert.deepEqual([both.error, both.unloaded, both.calls.filter((c) => c.startsWith('bootout')).length], [undefined, true, 2]);

  const userJobs = { [label]: running(77) };
  const refused = hold({ userJobs, refuse: label, onKill: () => { userJobs[label] = stopped; } });
  assert.deepEqual([refused.error, refused.still_loaded, refused.killed], [undefined, true, [77]]);
  const slow = hold({ jobs: { [label]: stopped }, userJobs: { [label]: running(77) }, refuse: label });
  assert.deepEqual([slow.error, slow.stopping, slow.pid], [undefined, true, 77]);
  const stuck = hold({ jobs: { [label]: stopped }, userJobs: { [label]: running(77) }, refuse: label }, { asked: { [`user/${UID}/${label}`]: { pid: 77, since: 0 } } });
  assert.match(stuck.error, /still running as pid 77 \d+ minutes after hold first told it to stop; sent SIGTERM to pid 77\. Check with/);

  assert.equal(stuck.still_loaded, undefined, 'one copy held and one failed is a failure');
  const partly = hold({ jobs: { [label]: stopped }, userJobs: { [label]: stopped } }, { run: (() => {
    const lc = fakeLaunchctl({ disabledList: { ...off }, jobs: { [label]: stopped }, userJobs: { [label]: stopped } });
    const no = fakeLaunchctl({ disabledList: { ...off }, jobs: {}, refuse: label });
    return (file, args) => (args[0] === 'bootout' && args[1].startsWith('user/') ? no : lc).run(file, args);
  })() });
  assert.deepEqual([partly.error, partly.unloaded, partly.still_loaded], [undefined, false, true], 'loaded in either is loaded');

  const back = hold({ disabledList: {}, userJobs: { [label]: running(77) } }, { dry: true });
  assert.match(back.text, /would disable it again.*would try to unload it.*would stop it \(pid 77\)/);
  assert.ok(back.calls.every((c) => c.startsWith('print')) && !back.killed.length, 'a preview changes nothing');
  assert.equal(hold({}).text, '', 'in neither domain: off already');

  const lc = fakeLaunchctl({ disabledList: { ...off }, jobs: {} });
  const run = (file, args) => args[1].startsWith('user/') ? { status: 1, stderr: 'denied' } : lc.run(file, args);
  assert.match(holdDisabled([label], { uid: UID, run })[0].error, /print failed: denied/, 'an unread domain is not an empty one');
});

test('the command finds a job in the user domain, and says so in JSON and in a quiet run', () => {
  const label = 'com.apple.geod', launchd = { disabledList: { [label]: true }, jobs: {}, userJobs: { [label]: running(77) } };
  assert.match(cli(['--why', 'test'], launchd, { label }).stdout, /com\.apple\.geod: unload it and stop it \(pid 77\)/);
  assert.match(cli(['--quiet'], launchd, { label }).stdout, /unload it/);
  assert.equal(JSON.parse(cli(['--quiet', '--json'], launchd, { label }).stdout).rows[0].unloaded, true);
  const failed = cli(['--quiet'], { ...launchd, stayLoaded: label }, { label, stopOnSignal: true });
  assert.equal(failed.status, 1, failed.stdout + failed.stderr);
});

test('hold reports unloading a disabled but idle timer, not "off already"', () => {
  const r = cli(['--why', 'test'], { disabledList: { [timer]: 'disabled' }, jobs: { [timer]: idle } });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /com\.example\.timer: unload/);
});

test('only the listed idle timer is unloaded, verified absent and left alone next time', () => {
  const jobs = { [timer]: idle, 'com.example.timer.helper': running(50) };
  const lc = fakeLaunchctl({ disabledList: { [timer]: true }, jobs });
  const killed = [];
  const hold = () => holdDisabled([timer], { uid: UID, run: lc.run, kill: (pid) => killed.push(pid) });
  const rows = hold();
  assert.deepEqual(acted(rows), [{ label: timer, disabled_again: false, unloaded: true, stopped: false, pid: null }]);
  assert.deepEqual(jobs, { 'com.example.timer.helper': running(50) });
  assert.deepEqual(lc.calls.filter((c) => !c.startsWith('print-disabled')), [
    `print gui/${UID}/${timer}`, `bootout gui/${UID}/${timer}`, `print gui/${UID}/${timer}`, `print user/${UID}/${timer}`,
  ]);
  lc.calls.length = 0;
  assert.deepEqual(acted(hold()), []);
  assert.deepEqual(lc.calls, [`print-disabled gui/${UID}`, `print gui/${UID}/${timer}`, `print user/${UID}/${timer}`]);
  assert.deepEqual(killed, []);
});

test('disable before unloading a running job; never signal the old PID after it is gone', () => {
  const lc = fakeLaunchctl({ disabledList: { 'com.apple.mediaanalysisd': false, 'bot.ouro.other': true }, jobs: { 'com.apple.mediaanalysisd': running(4242) } });
  const killed = [];
  const rows = holdDisabled(['com.apple.mediaanalysisd'], { uid: UID, run: lc.run, kill: (pid) => killed.push(pid) });
  assert.deepEqual(rows, [{ label: 'com.apple.mediaanalysisd', disabled_again: true, unloaded: true, stopped: true, pid: 4242 }]);
  assert.deepEqual(killed, []);
  assert.deepEqual(lc.calls.filter((c) => !c.startsWith('print')), [`disable gui/${UID}/com.apple.mediaanalysisd`, `bootout gui/${UID}/com.apple.mediaanalysisd`]);
  assert.match(renderHold(rows), /disable it again.*unload.*stop it \(pid 4242\)/);
});

test('refusal and continued presence are per-job errors, not a reason to skip the next job', () => {
  const lc = fakeLaunchctl({ disabledList: { [timer]: true, 'job.stuck': true, 'job.off': true },
    jobs: { [timer]: idle, 'job.stuck': idle, 'job.next': idle }, refuse: timer, stayLoaded: 'job.stuck' });
  const killed = [];
  const rows = holdDisabled([timer, 'job.stuck', 'job.off', 'job.next'], { uid: UID, run: lc.run, kill: (pid) => killed.push(pid) });
  assert.match(rows[0].error, /bootout.*Operation not permitted.*still loaded/);
  assert.match(rows[1].error, /still loaded/);
  assert.equal(rows[0].unloaded, false);
  assert.equal(rows[1].unloaded, false);
  assert.equal(rows[3].unloaded, true);
  assert.deepEqual(acted(rows).map((r) => r.label), [timer, 'job.stuck', 'job.next']);
  assert.deepEqual(killed, []);
});

test('only an explicit service-not-found confirms absence; a bad inspection or disable is an error', () => {
  for (const [op, result] of [
    ['print-disabled', { status: 1 }], ['print-disabled', { status: 0, stdout: 'unknown' }],
    ['disable', { status: 1 }], ['disable', { status: 0 }], // success without changing the setting
    ['print', { status: 1, stderr: 'denied' }], ['print', { status: null, error: { code: 'ENOENT' } }],
    ['print', { status: 0, stdout: '' }], ['print', { status: 0, stdout: `gui/502/${timer} = {\n${running(77)}\n}` }],
  ]) {
    const lc = fakeLaunchctl({ disabledList: { [timer]: op !== 'disable' }, jobs: {} });
    const run = (file, args) => args[0] === op ? result : lc.run(file, args);
    const rows = holdDisabled([timer], { uid: UID, run, kill: assert.fail });
    assert.match(rows[0].error, new RegExp(op));
    assert.equal(acted(rows).length, 1);
    assert.ok(!lc.calls.some((c) => /^(disable|bootout) /.test(c)));
  }
});

test('a label that is not a launchd label is rejected without any launchctl call for it', () => {
  const lc = fakeLaunchctl({ disabledList: {}, jobs: {} });
  const rows = holdDisabled(['../etc', ['ok.label'], 'ok.label'], { uid: UID, run: lc.run, kill: assert.fail });
  assert.deepEqual(rows[0], { label: '../etc', error: 'not a launchd label' });
  assert.equal(rows[1].error, 'not a launchd label');
  assert.ok(!lc.calls.some((c) => c.includes('../etc')));
});

// The Copilot app's own login item is a LaunchAgent labelled "GitHub Copilot" (a space, not reverse-DNS). Holding it
// keeps a reboot from reopening the app outside restart-copilot (housesitter#1343); it must not be rejected as invalid.
test('a launchd label with a space (the app login item) is held, not rejected', () => {
  const lc = fakeLaunchctl({ disabledList: { 'GitHub Copilot': 'enabled' }, jobs: { 'GitHub Copilot': idle } });
  const rows = holdDisabled(['GitHub Copilot'], { uid: UID, run: lc.run, kill: assert.fail });
  assert.equal(rows[0].error, undefined);
  assert.equal(rows[0].disabled_again, true);
  assert.ok(lc.calls.includes(`disable gui/${UID}/GitHub Copilot`));
  assert.ok(lc.calls.includes(`bootout gui/${UID}/GitHub Copilot`));
});

test('after a refusal only a freshly reported running PID gets SIGTERM; the refusal still counts', () => {
  const nested = `${idle}\n\tspawn = {\n\t\tstate = running\n\t\tpid = 99\n\t}`;
  for (const [after, expected] of [[running(88), [88]], [running(1), []], [running('77x'), []], [running(4294967296), []], [nested, []], [null, []]]) {
    const jobs = { [timer]: running(77) };
    const lc = fakeLaunchctl({ disabledList: { [timer]: true }, jobs, refuse: timer });
    const run = (file, args) => {
      if (args[0] === 'bootout') jobs[timer] = after;
      return lc.run(file, args);
    };
    const killed = [];
    const rows = holdDisabled([timer], { uid: UID, run, kill: (pid) => killed.push(pid) });
    assert.deepEqual(killed, expected);
    assert.match(rows[0].error, /bootout/);
    if (expected.length) assert.match(renderHold(rows), /sent SIGTERM to pid 88/);
    assert.equal(rows[0].unloaded, false);
  }
});

test('an unloaded job that lost its disable is not off', () => {
  const disabledList = { [timer]: true };
  const lc = fakeLaunchctl({ disabledList, jobs: { [timer]: idle } });
  const run = (file, args) => {
    if (args[0] === 'bootout') disabledList[timer] = false;
    return lc.run(file, args);
  };
  const rows = holdDisabled([timer], { uid: UID, run, kill: assert.fail });
  assert.match(rows[0].error, /disabled/);
});

test('a failed post-bootout inspection is neither absence nor permission to signal a stale PID', () => {
  const lc = fakeLaunchctl({ disabledList: { [timer]: true }, jobs: { [timer]: running(77) } });
  const run = (file, args) => args[0] === 'print' && lc.calls.some((c) => c.startsWith('bootout '))
    ? { status: null, error: { code: 'ETIMEDOUT' } } : lc.run(file, args);
  const killed = [];
  const rows = holdDisabled([timer], { uid: UID, run, kill: (pid) => killed.push(pid) });
  assert.match(rows[0].error, /print.*ETIMEDOUT/);
  assert.equal(rows[0].unloaded, false);
  assert.deepEqual(killed, []);
});

test('a kill that fails is reported in the row, not thrown', () => {
  const lc = fakeLaunchctl({ disabledList: { 'bot.ouro.x': true }, jobs: { 'bot.ouro.x': running(77) }, refuse: 'bot.ouro.x' });
  const rows = holdDisabled(['bot.ouro.x'], {
    uid: UID,
    run: lc.run,
    kill: () => { throw Object.assign(new Error('denied'), { code: 'EPERM' }); },
  });
  assert.match(renderHold(rows), /✗ bot\.ouro\.x: .*bootout.*could not stop pid 77: EPERM/);
});

test('a dry run changes nothing and says what it would do', () => {
  const lc = fakeLaunchctl({ disabledList: { 'bot.ouro.x': false, [timer]: true }, jobs: { 'bot.ouro.x': running(9), [timer]: idle } });
  const killed = [];
  const rows = holdDisabled(['bot.ouro.x', timer], { uid: UID, run: lc.run, kill: (pid) => killed.push(pid), dry: true });
  assert.deepEqual(killed, []);
  assert.ok(lc.calls.every((c) => c.startsWith('print')));
  assert.match(renderHold(rows), /would disable it again.*would unload.*would stop it \(pid 9\)/);
  assert.match(renderHold(rows), /com\.example\.timer: would unload/);
});

test('--quiet shows changes and errors only; JSON and exit status distinguish refusal and failed preview', () => {
  const off = { disabledList: { [timer]: true }, jobs: {} };
  const loaded = { ...off, jobs: { [timer]: idle } };
  const quiet = cli(['--quiet'], off);
  assert.equal(quiet.status, 0, quiet.stderr);
  assert.equal(quiet.stdout, '');
  assert.match(cli(['--quiet'], loaded).stdout, /unload/);
  const refused = cli(['--quiet'], { ...loaded, refuse: timer });
  assert.equal(refused.status, 1);
  assert.match(refused.stdout, /bootout.*still loaded/);
  const json = cli(['--quiet', '--json'], { ...loaded, refuse: timer });
  assert.equal(json.status, 1);
  const result = JSON.parse(json.stdout);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'action-failed');
  assert.match(result.rows[0].error, /bootout.*still loaded/);
  const dry = cli(['--dry-run', '--json'], { ...loaded, printError: { status: 1 } });
  assert.equal(dry.status, 1);
  const preview = JSON.parse(dry.stdout);
  assert.equal(preview.nothing_done, true);
  assert.equal(preview.ok, false);
  assert.match(preview.rows[0].error, /print/);
});

test('with no launchd_disabled list, hold refuses and names the key; --quiet stays silent; --dry-run names its audience', () => {
  const loud = cli(['--why', 'test']);
  assert.notEqual(loud.status, 0);
  assert.match(loud.stdout + loud.stderr, /launchd_disabled/);
  const quiet = cli(['--quiet']);
  assert.equal(quiet.status, 0, quiet.stderr);
  assert.equal(quiet.stdout, '');
  const dry = cli(['--dry-run']);
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /other people see it/);
});

test('a job of ours that launchd starts while it is listed does nothing; run by hand, or unlisted, it runs', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kept-off-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = path.join(dir, 'config.json');
  const label = 'bot.ouro.housesitter.disk-prune';
  // A stand-in for being started by launchd, whose jobs have pid 1 as their parent.
  const byLaunchd = 'data:text/javascript,Object.defineProperty(process,"ppid",{get:()=>1})';
  // Never the real launchctl: it would unload this Mac's own job.
  const asked = path.join(dir, 'asked');
  fs.writeFileSync(path.join(dir, 'launchctl'), `#!/bin/sh\necho "$@" >> '${asked}'\n`, { mode: 0o755 });
  const start = (listed, parent, by = label) => {
    fs.writeFileSync(config, JSON.stringify({ launchd_disabled: listed }));
    return spawnSync(process.execPath, [...(parent ? ['--import', parent] : []), BIN, '--version'], { encoding: 'utf8', env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, HOUSESITTER_CONFIG: config, XPC_SERVICE_NAME: by } });
  };
  const ran = start([], null).stdout;
  assert.ok(ran.trim());

  const off = start([label], byLaunchd);
  assert.equal(off.status, 0, off.stderr);
  assert.match(off.stdout, /disk-prune is listed under launchd_disabled in .*, so it did nothing/);
  assert.equal(start([label], null).stdout, ran, 'a person can still run it');
  assert.equal(start(['bot.ouro.housesitter.build-sweep'], byLaunchd).stdout, ran, 'another job is off');
  assert.equal(start(null, byLaunchd).stdout, ran, 'no list');
  assert.equal(fs.existsSync(asked), false, 'a job on a timer stays loaded');

  const keeper = 'bot.ouro.housesitter.copilot-resume';
  assert.equal(start([label], byLaunchd, keeper).stdout, ran);
  assert.equal(fs.existsSync(asked), false);
  assert.match(start([keeper], byLaunchd, keeper).stdout, /copilot-resume is listed/);
  assert.equal(fs.readFileSync(asked, 'utf8'), `bootout gui/${process.getuid()}/${keeper}\n`, 'launchd would start it again every ten seconds');
});
