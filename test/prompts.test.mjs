import './setup.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { test } from 'node:test';
import { askers, closeAbandoned, nameOf, openPrompts, openerOf, parsePs, pass, readPrompts, readPromptsNow, realDeps, renderPrompts, savedPrompts, signIn, tellOfPrompts, whyNotDeny } from '../src/prompts.mjs';

const MIN = 60000, T0 = Date.parse('2026-12-23T17:00:00Z');
const AUTH = '/Users/a/.azureauth/0.9.5/azureauth aad --client 11111111-2222 --tenant organizations --output token --mode web --scope api://secret-app-id/WorkIQAgent.Ask';
const APP = '1031 1 01-17:24:06 /Applications/GitHub Copilot.app/Contents/MacOS/github';
// One session of the app, waiting for its sign-in, as `ps` showed it on 23 December.
const session = (n, age = '00:23') => `${2000 + n} 1031 01:00 /Users/a/.config/agency/CurrentVersion/agency copilot --no-auto-update --copilot-path /x/copilot-runtime --token hunter2\n${6000 + n} ${2000 + n} ${age} ${AUTH}`;

function mac({ ps = '', windows = [], log = '', crashes = [], compliance = null, told = true } = {}) {
  const m = { ps, windows, log, crashes, compliance, told, sent: [], logReads: 0, state: fs.mkdtempSync(path.join(os.tmpdir(), 'hs-prompts-')) };
  const deps = { loginSession: () => 'synthetic-login', host: 'mini', uid: 501, ps: async () => m.ps, jobs: async () => new Map([[700, 'com.microsoft.agency.session-manager'], [1031, 'application.com.github.githubapp.1']]), windows: async () => { if (m.windows instanceof Error) throw m.windows; return m.windows; }, log: async () => { m.logReads += 1; return m.log; }, crashes: async () => m.crashes, compliance: () => m.compliance };
  m.pass = (min, o = {}) => pass({ state: m.state, now: T0 + min * MIN, deps, tell: async (t, o2) => { assert.equal(o2?.quiet, true, 'the reply is not kept'); m.sent.push(t); return { ok: m.told }; }, ...o });
  return m;
}
const win = (id, owner, width = 460) => ({ id, owner, width });

test('the check-in tells of a prompt that waits, not of one that comes and goes', async () => {
  const look = (before, ...now) => openPrompts(before, { windows: async () => now, words: async () => null }, T0);
  const first = await look([], win(1, 'SecurityAgent'), win(2, 'SecurityAgent'), win(3, 'Problem Reporter'), win(4, 'Finder'));
  assert.deepEqual([first.up.map((w) => w.key), first.say], [['SecurityAgent 1', 'SecurityAgent 2'], []], 'a person may be typing in it');
  assert.deepEqual((await look(first.up, win(1, 'SecurityAgent'), win(2, 'SecurityAgent'))).say, ['a password or keychain prompt is waiting on its screen']);
  assert.deepEqual((await look(first.up, win(5, 'SecurityAgent'))).say, [], 'another one, just opened');
  assert.deepEqual(await look(first.up), { up: [], say: [], observedAt: T0 });
});

test('the agent hears once about each prompt that stays up, with where, how long, what asked and what to do', async () => {
  const m = mac({ log: 'securityd[1] displaying keychain prompt for /Applications/Foo.app/Contents/MacOS/foo(43844)' }), sent = [], ranges = [];
  const deps = { ps: async () => '', jobs: async () => new Map(), words: async () => said, log: async (range) => { ranges.push(range); return m.log; } };
  let up = [], ok = true, said = null, looked = [];
  const logs = [];
  const beat = async (min, ...windows) => {
    ({ up } = await openPrompts(up, { windows: async () => windows, words: deps.words, looked }, T0 + min * MIN));
    up = await tellOfPrompts(JSON.parse(JSON.stringify(up)), async (t, { logged, quiet }) => { assert.equal(quiet, true, 'its reply is never kept, whether or not the words were read'); sent.push(t); logs.push(logged); return { ok }; }, { name: "Ada's Mac mini", deps, now: T0 + min * MIN });
  };
  for (let i = 0; i < 5; i += 1) await beat(i, win(1, 'SecurityAgent'));
  assert.equal(sent.length, 0, 'a person may still be answering it');
  for (let i = 5; i < 20; i += 1) await beat(i, win(1, 'SecurityAgent'));
  assert.equal(sent.length, 1);
  assert.match(sent[0], /^Ada's Mac mini: a prompt is waiting on this Mac's screen/);
  assert.match(sent[0], /a password or keychain prompt \(SecurityAgent\), up for 5 minutes, since \d\d:\d\d on .*2026\. Asked for by Foo\./);
  assert.match(sent[0], /identify the program and saved item, and check why it is asking/);
  assert.match(sent[0], /Age and prompt type are not reasons to close it/);
  assert.match(sent[0], /never copy them into GitHub/);
  assert.match(sent[0], /1\. This Mac's config has no KVM for it/);
  assert.doesNotMatch(sent[0], /housesitter (?:look|screenshot|click)/, 'no command that cannot work here');
  assert.deepEqual(ranges, [{ from: T0 - 2 * MIN, to: T0 + 5000 }], 'only the log from when it came');

  // Another one is told on its own, and one that could not be sent is tried again five minutes later.
  ok = false;
  for (let i = 20; i < 27; i += 1) await beat(i, win(1, 'SecurityAgent'), win(2, 'CoreServicesUIAgent'));
  assert.equal(sent.length, 2);
  assert.doesNotMatch(sent[1], /SecurityAgent/);
  assert.match(sent[1], /What asked for it isn't known\.\n  What it says could not be read from here\./);
  ok = true;
  for (let i = 27; i < 40; i += 1) await beat(i, win(1, 'SecurityAgent'), win(2, 'CoreServicesUIAgent'));
  assert.equal(sent.length, 3);

  // One an older release had already seen: nobody knows since when, or what asked.
  const file = path.join(m.state, 'old.json');
  fs.writeFileSync(file, '["SecurityAgent 7"]');
  fs.utimesSync(file, T0 / 1000, (T0 - 150 * MIN) / 1000);
  up = savedPrompts(file);
  for (let i = 40; i < 50; i += 1) await beat(i, win(7, 'SecurityAgent'));
  assert.equal(sent.length, 4);
  assert.match(sent[3], /up for at least 3 hours, since before .*What asked for it isn't known/);
  assert.equal(ranges.length, 1);

  deps.ps = async () => { throw new Error('ps failed'); };
  for (let i = 50; i < 60; i += 1) await beat(i, win(8, 'SecurityAgent'));
  assert.equal(sent.length, 5, 'it is told even when who asked cannot be looked up');

  // What it says, by its own window's number, and since when the heartbeat saw it.
  said = { 9: ['Foo wants to use your confidential information', 'Foo wants to use your confidential information', 'Deny'], 8: ['Another one'] };
  looked = [{ id: 9, owner: 'SecurityAgent', at: new Date(T0 - 180 * MIN).toISOString(), up: true }, { id: 9, owner: 'CoreServicesUIAgent', at: new Date(0).toISOString(), up: true }];
  await beat(60, win(9, 'SecurityAgent'));
  assert.equal(sent.length, 6, 'it has waited long before the first check-in saw it');
  assert.match(sent[5], /up for 4 hours, since /);
  assert.match(sent[5], /It says: "Foo wants to use your confidential information \/ Deny"/);
  assert.doesNotMatch(sent[5], /Another one/);
  assert.doesNotMatch(JSON.stringify([up, logs]), /confidential/, 'the words are not kept');
  assert.match(logs[5], /SecurityAgent[^]*It says: \(not kept here\)/);
});

test('a notice that a program quit is not a prompt', async () => {
  const quit = ['Google Chrome quit unexpectedly.', 'Click Reopen to open it again.'], ask = ['Foo would like to find devices on your local network.'];
  const both = [win(1, 'UserNotificationCenter'), win(2, 'UserNotificationCenter')];
  let reads = 0, said = { 1: quit, 2: ask };
  const words = async () => { reads += 1; return said; }, sent = [], tell = async (t) => { sent.push(t); return { ok: true }; };
  const look = (before, now) => openPrompts(before, { windows: async () => now, words }, T0);
  const first = await look([], both), second = await look(first.up, both), third = await look(second.up, both);
  assert.equal(reads, 1, 'the words are read once');
  assert.deepEqual(second.up.map((w) => w.notice), [true, false]);
  assert.deepEqual(third.say, ['a system prompt is waiting on its screen'], 'the other one is a question');
  assert.deepEqual((await look(third.up, [both[0]])).say, []);
  await tellOfPrompts(third.up, tell, { name: 'mini', kvm: 'mini', deps: { words }, now: T0 + 10 * MIN });
  assert.equal(sent.length, 1);
  assert.match(sent[0], /a prompt is waiting[^]*local network/);
  assert.match(sent[0], /housesitter screenshot mini --out prompt\.jpg, then housesitter click mini <x> <y> --why /);
  assert.doesNotMatch(sent[0], /Chrome/);

  // Where the first read failed it counts as a prompt until the next one.
  said = null;
  const unread = await look((await look([], [both[0]])).up, [both[0]]);
  assert.equal(unread.say.length, 1);
  said = { 1: quit };
  const after = await tellOfPrompts(unread.up, tell, { name: 'mini', deps: { words }, now: T0 + 10 * MIN });
  assert.equal(sent.length, 1);
  assert.deepEqual((await look(after, [both[0]])).say, []);
});

function crashFixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-crashes-'));
  const dir = path.join(home, 'Library', 'Logs', 'DiagnosticReports');
  fs.mkdirSync(dir, { recursive: true });
  const deps = { appCrashes: realDeps({ home, uid: 501 }).appCrashes, words: async () => null };
  const report = (name, seconds, platform, { header, body, written = seconds } = {}) => {
    const file = path.join(dir, `private-filename-${fs.readdirSync(dir).length}.ips`);
    const procPath = platform === 7 ? `/Users/private-user/Library/Developer/CoreSimulator/Devices/private-id/data/${name}.app/${name}` : `/Applications/${name}.app/Contents/MacOS/${name}`;
    const captureTime = new Date(T0 + seconds * 1000).toISOString().replace('T', ' ').replace('Z', '0 +0000');
    fs.writeFileSync(file, `${JSON.stringify({ bug_type: '309', app_name: name, bundleID: 'private.bundle', platform, ...header })}\n${JSON.stringify({ procName: name, procPath, captureTime, asi: { details: ['private-text'] }, ...body })}`);
    fs.utimesSync(file, T0 / 1000 + written, T0 / 1000 + written);
    return file;
  };
  const windows = async () => [win(1, 'UserNotificationCenter')];
  const send = async (up, ok = true) => {
    const sent = [];
    const saved = await tellOfPrompts(up, async (text, { logged, quiet }) => {
      assert.equal(quiet, true);
      sent.push({ text, logged });
      return { ok };
    }, { name: 'Orchard', deps, now: T0 + 10 * MIN });
    return { ...sent[0], saved };
  };
  return { deps, report, send, windows };
}

test('an unreadable system prompt gets a private crash clue for its own first sighting, never a diagnosis', async () => {
  const { deps, windows, report, send } = crashFixture();
  report('Orchard Demo', -40, 7);
  report('Editor', 68, 1, { written: 73 });
  report('Old', -3600, 1);
  report('Tool', -1, 1, { body: { procPath: '/usr/bin/Tool' } });
  const first = await openPrompts([], { ...deps, windows }, T0);
  const both = async () => [...(await windows()), win(2, 'UserNotificationCenter')];
  const second = await openPrompts(first.up, { ...deps, windows: both }, T0 + 70000);
  const { text, logged, saved } = await send(second.up);
  assert.match(text, /2 prompts are waiting/);
  const [, a, b] = text.split('- a system prompt');
  assert.match(a, /"Orchard Demo" \(simulator\).*may be unrelated/);
  assert.match(b, /"Editor" \(Mac app\).*may be unrelated/);
  assert.doesNotMatch(text, /private[-.]|Old|Tool|\.ips|\/Users|\/Applications/);
  assert.doesNotMatch(JSON.stringify([logged, saved, second]), /Orchard Demo|Editor|private[-.]|simulator|Mac app/);
  assert.deepEqual(saved.map((w) => w.notice), [undefined, undefined]);
  assert.equal((await send(saved)).text, undefined, 'no second notice');
  const later = await openPrompts(saved, { windows: both, words: async () => ({ 1: ['Demo quit unexpectedly.'], 2: ['Allow access?'] }) }, T0 + 20 * MIN);
  assert.deepEqual(later.up.map((w) => w.notice), [true, false]);
  assert.deepEqual(later.say, ['a system prompt is waiting on its screen']);
});

test('a delayed or unsafe report rules out a competing clue only at the time of the crash', async () => {
  for (const name of ['Delayed', 'Unsafe@private.test']) {
    const { deps, windows, report, send } = crashFixture();
    report('First', -2, 1);
    report(name, -30, 7, { written: 65 });
    report('Second', 69, 1);
    const first = await openPrompts([], { ...deps, windows }, T0);
    const both = await openPrompts(first.up, { ...deps, windows: async () => [...(await windows()), win(2, 'UserNotificationCenter')] }, T0 + 70000);
    assert.doesNotMatch((await send(first.up)).text, /"First"|Delayed|Unsafe/);
    const { text } = await send(both.up);
    assert.doesNotMatch(text, /"First"|Delayed|Unsafe/);
    assert.match(text, /"Second" \(Mac app\)/);
  }
});

test('nearby reports cannot identify a readable question, another window or an ambiguous crash', async () => {
  const { deps, windows, report, send } = crashFixture();
  const { up } = await openPrompts([], { ...deps, windows }, T0);
  report('Orchard Demo', -2, 6);
  const second = { ...up[0], key: 'UserNotificationCenter 2' };
  for (const group of [[{ ...up[0], earlier: true }], [{ ...up[0], notice: false, known: true }], [...up, second], [...up, { ...second, notice: true }]]) {
    assert.doesNotMatch((await send(group)).text, /Orchard Demo/);
  }
  deps.words = async () => ({ 1: ['Would you allow access?'] });
  assert.doesNotMatch((await send(up)).text, /Orchard Demo/);
  deps.words = async () => null;
  assert.match((await send(up)).text, /"Orchard Demo" \(Mac app\)/);
  report('Orchard Demo', -30, 6);
  assert.match((await send([...up, second])).text, /"Orchard Demo" \(Mac app\)/, 'both reports name the same app');
  report('Other', -3, 7);
  const { text } = await send([...up, second, { ...second, key: 'UserNotificationCenter 3' }]);
  assert.match(text, /What asked for it isn't known/);
  assert.doesNotMatch(text, /Orchard Demo|Other/);
});

test('an iOS app need not be a simulator app, and an incomplete search does not single it out', async () => {
  const { deps, windows, report, send } = crashFixture();
  const { up } = await openPrompts([], { ...deps, windows }, T0);
  const app = report('Sketch', -2, 2, { body: { procPath: '/Applications/Sketch.app/Sketch' } });
  fs.symlinkSync(app, `${app}.ips`);
  const { text } = await send(up);
  assert.match(text, /"Sketch".*may be unrelated/);
  assert.doesNotMatch(text, /simulator|Mac app/);
  const broken = report('Broken', -3, 1);
  fs.writeFileSync(broken, '{"bug_type":"309"}\n{');
  fs.utimesSync(broken, T0 / 1000, T0 / 1000);
  const incomplete = await send(up);
  assert.match(incomplete.text, /could not check the crash reports/);
  assert.doesNotMatch(incomplete.text, /Sketch|Broken|private[-.]/);
});

test('stale, unsafe and non-crash reports leave the prompt unknown and eligible for retry', async () => {
  for (const args of [
    ['Old', -61, 1, { written: 0 }], ['After', 2, 1],
    ['Stackshot', -2, 1, { header: { bug_type: '288' } }],
    ['StillRunning', -2, 1, { body: { isNonFatal: true } }],
    ['Simulated', -2, 7, { body: { isSimulated: true } }],
    ['Unsafe\nprivate-text', -2, 1], ['Someone@private.test', -2, 1],
  ]) {
    const { deps, windows, report, send } = crashFixture();
    const { up } = await openPrompts([], { ...deps, windows }, T0);
    report(...args);
    const { text, logged, saved } = await send(up, false);
    assert.match(text, /What asked for it isn't known/);
    assert.doesNotMatch(JSON.stringify([text, logged, saved]), /Old|After|Stackshot|StillRunning|Simulated|Unsafe|private[-.]/);
    assert.ok(saved[0].tried_at);
  }
});

test('a crash notice that could not be read stops counting once its words can be, before and after the message', async () => {
  const quit = ['Example quit unexpectedly.'], ask = ['Example would like to find devices.'], both = [win(1, 'UserNotificationCenter'), win(2, 'UserNotificationCenter')];
  for (const none of [null, {}, { 1: [], 2: [] }]) {
    for (const readable of [3, 7, 300, 1450]) {
      let reads = 0, up = [], say, sent = 0;
      const beat = async (min) => {
        const words = async () => { reads += 1; return min < readable ? none : { 1: quit, 2: ask }; }, now = T0 + min * MIN;
        const saved = JSON.stringify(up), was = up;
        ({ up, say } = await openPrompts(up, { windows: async () => both, words }, now));
        assert.equal(JSON.stringify(was), saved, 'the check-in saves only what differs from this');
        up = await tellOfPrompts(JSON.parse(JSON.stringify(up)), async () => { sent += 1; return { ok: true }; }, { name: 'mini', deps: { words }, now });
      };
      for (let i = 0; i < readable; i += 1) await beat(i);
      assert.deepEqual(up.map((w) => w.notice), [undefined, undefined]);
      assert.ok(reads < 40, `${reads} reads: each can open a tab in Orca`);
      for (let i = readable; i < readable + 61; i += 1) await beat(i);
      assert.deepEqual(up.map((w) => w.notice), [true, false], `readable at minute ${readable}`);
      assert.equal(say.length, 1, 'the question still counts');
      assert.deepEqual((await openPrompts(up.slice(0, 1), { windows: async () => both.slice(0, 1), words: async () => null }, T0 + 999 * MIN)).say, []);
      assert.equal(sent, 1);
      const settled = reads;
      await beat(readable + 200);
      assert.equal(reads, settled, 'once known, never read again');
    }
  }
});

test('a crash notice an older release saved as a question is read again, also when the first read fails', async () => {
  const old = { key: 'UserNotificationCenter 1', owner: 'UserNotificationCenter', at: new Date(T0).toISOString(), notice: false, told: new Date(T0 + 5 * MIN).toISOString() };
  const look = (before, min, words) => openPrompts(before, { windows: async () => [win(1, 'UserNotificationCenter')], words: async () => words }, T0 + min * MIN);
  const quit = { 1: ['Example quit unexpectedly.'] };
  const once = await look([old], 60, quit);
  assert.deepEqual([once.say, once.up[0].notice, once.up[0].told], [[], true, old.told]);
  const failed = await look([old], 60, null), later = await look(failed.up, 91, quit);
  assert.deepEqual([failed.say.length, later.say], [1, []]);
});

test('words that come with another prompt are used at once', async () => {
  const both = [win(1, 'UserNotificationCenter'), win(2, 'UserNotificationCenter')], quit = { 1: ['Example quit unexpectedly.'] };
  const waiting = { key: 'UserNotificationCenter 1', owner: 'UserNotificationCenter', at: new Date(T0).toISOString(), read_at: new Date(T0 + 100 * MIN).toISOString(), told: new Date(T0).toISOString() };
  const other = { key: 'UserNotificationCenter 2', owner: 'UserNotificationCenter', at: new Date(T0 + 101 * MIN).toISOString() };
  const r = await openPrompts([waiting, other], { windows: async () => both, words: async () => quit }, T0 + 102 * MIN);
  assert.deepEqual(r.up.map((w) => w.notice), [true, undefined]);
});

test('the one message has the words if they can be read by then, however lately a read failed', async () => {
  for (const ahead of [0, 0.5, 1, 1.5, 1.9]) {
    const looked = [{ id: 1, owner: 'UserNotificationCenter', at: new Date(T0 - ahead * MIN).toISOString(), up: true }], sent = [];
    let up = [];
    for (let i = 0; i < 8; i += 1) {
      const words = async () => (i < 4 ? null : { 1: ['Example asks for something.'] }), now = T0 + i * MIN;
      ({ up } = await openPrompts(up, { windows: async () => [win(1, 'UserNotificationCenter')], words, looked }, now));
      up = await tellOfPrompts(JSON.parse(JSON.stringify(up)), async (t) => { sent.push(t); return { ok: true }; }, { name: 'mini', deps: { words }, now });
    }
    assert.equal(sent.length, 1);
    assert.match(sent[0], /Example asks for something/, `seen ${ahead} minutes earlier`);
  }
});

test('a message that keeps failing does not read the words each time', async () => {
  for (const owner of ['UserNotificationCenter', 'SecurityAgent']) {
    let up = [], reads = 0, tries = 0, said = null, text;
    const words = async () => { reads += 1; return said; };
    const beat = async (min) => {
      ({ up } = await openPrompts(up, { windows: async () => [win(1, owner)], words }, T0 + min * MIN));
      up = await tellOfPrompts(JSON.parse(JSON.stringify(up)), async (t) => { tries += 1; text = t; return { ok: false }; }, { name: 'mini', deps: { words, log: async () => '', ps: async () => '', jobs: async () => new Map() }, now: T0 + min * MIN });
    };
    for (let i = 0; i < 600; i += 1) await beat(i);
    assert.ok(tries > 100 && reads < 30, `${owner}: ${tries} tries, ${reads} reads`);
    said = { 1: ['Example asks for something.'] };
    for (let i = 600; i < 670; i += 1) await beat(i);
    assert.match(text, /Example asks for something/, 'and they are in the message once they can be read');
  }
});

test('sign-ins that one app keeps opening are told once, with what opens them and why they cannot finish', async () => {
  const m = mac({ compliance: { at: T0 - 60 * MIN, ok: false, items: ['Update macOS: 27.3.1 is required'] } });
  for (let i = 0; i < 12; i += 1) { m.ps = `${APP}\n${session(i)}`; await m.pass(i * 4); m.ps = m.ps.replace('00:23', '00:53'); await m.pass(i * 4 + 0.5); }
  assert.equal(m.sent.length, 1);
  const [text] = m.sent;
  assert.match(text, /^mini: sign-ins keep opening on this Mac's screen\.\n`agency copilot`, started by the app GitHub Copilot, opened 3 sign-ins/);
  assert.match(text, /WorkIQAgent\.Ask/);
  assert.match(text, /not compliant: Update macOS: 27\.3\.1 is required/);
  assert.doesNotMatch(text, /hunter2|secret-app-id|1111/);
  assert.doesNotMatch(fs.readFileSync(path.join(m.state, 'prompts.json'), 'utf8'), /hunter2|secret-app-id|1111/);
  assert.equal(readPrompts(m.state, T0 + 45 * MIN).sign_ins[0].hour, 12);
  assert.match(renderPrompts(readPrompts(m.state, T0 + 45 * MIN)), /agency copilot.*12 in the last hour/);
});

test('a job that launchd restarts is one opener, by its label, and the message says how to stop it', async () => {
  const m = mac();
  for (let i = 0; i < 3; i += 1) { m.ps = `700 1 02:00 /Users/a/agency hub run\n${800 + i} 700 00:30 ${AUTH}`; await m.pass(i * 5); }
  assert.equal(m.sent.length, 1);
  assert.match(m.sent[0], /`agency hub run`, started by the launchd job com\.microsoft\.agency\.session-manager/);
  assert.match(m.sent[0], /launchctl bootout gui\/501\/com\.microsoft\.agency\.session-manager/);
});

test('one long sign-in, quick ones and two an hour are nothing to report; a slow pile over a day is', async () => {
  const m = mac({ ps: `${APP}\n${session(1)}` });
  for (let i = 0; i < 5; i += 1) { m.ps = `${APP}\n${session(1, `0${i}:23`)}`; await m.pass(i); }
  m.ps = `${APP}\n${session(2, '00:03')}\n${session(3, '00:04')}`; await m.pass(6);
  assert.equal(m.sent.length, 0);
  assert.equal(readPrompts(m.state, T0 + 6 * MIN).sign_ins[0].day, 1);
  for (let i = 1; i < 6; i += 1) { m.ps = `${APP}\n${session(10 + i)}`; await m.pass(i * 100); assert.equal(m.sent.length, i === 5 ? 1 : 0); }
});

test('the same cause is told again only after a day without it', async () => {
  const m = mac();
  let n = 0;
  const burst = async (at) => { for (let i = 0; i < 3; i += 1) { m.ps = `${APP}\n${session(n += 1)}`; await m.pass(at + i); } m.ps = ''; };
  await burst(0); await burst(20 * 60); await burst(40 * 60);
  assert.equal(m.sent.length, 1);
  await m.pass(66 * 60); await burst(67 * 60);
  assert.equal(m.sent.length, 2);
});

test('a report that did not reach the agent is kept and sent again, not on every beat', async () => {
  const m = mac({ told: false, ps: `${APP}\n${session(1)}\n${session(2)}\n${session(3)}` });
  await m.pass(0); await m.pass(1); await m.pass(2);
  assert.equal(m.sent.length, 1);
  m.told = true; await m.pass(6); await m.pass(12);
  assert.equal(m.sent.length, 2);
  assert.equal(m.sent[0], m.sent[1]);
});

test('standing prompts are reported independently without inventing a shared cause from their types', async () => {
  const m = mac({ windows: [win(1, 'Single Sign-On', 809), win(2, 'universalAccessAuthWarn'), win(9, 'Microsoft Edge', 2000), win(8, 'SecurityAgent', 40)], crashes: ['agency', 'agency'], ps: '60118 1 03:00 /usr/libexec/replayd', log: 'x event=intake v=1 req=3a origin=tccd svc=screenCapture display=forceShow src=60118 dst=-' });
  await m.pass(0); await m.pass(2); await m.pass(4);
  assert.equal(m.sent.length, 0);
  m.windows.push(win(3, 'Problem Reporter'));
  await m.pass(6);
  assert.equal(m.sent.length, 1);
  await m.pass(6.5);
  assert.equal(m.sent.length, 2);
  for (let i = 4; i < 10; i += 1) await m.pass(i * 2);
  assert.equal(m.sent.length, 2);
  assert.match(m.sent[1], /Asked for by replayd, for screenCapture/);
  assert.doesNotMatch(m.sent.join('\n'), /Problem Reporter|prompts are piling up/);
});

test('three brief appearances get one informational repeat report, not individual notices', async () => {
  const m = mac({ log: 'securityd[1] displaying keychain prompt for /Applications/Azure VPN Client.app/Contents/PlugIns/MacTunnelExtension.appex(43844)' });
  for (let i = 0; i < 8; i += 1) { m.windows = i % 2 ? [] : [win(100 + i, 'SecurityAgent')]; await m.pass(i * 3); }
  assert.equal(m.sent.length, 1);
  assert.match(m.sent[0], /3 appearances.*password or keychain prompt/);
  assert.match(m.sent[0], /not evidence of a shared cause/);
  assert.match(m.sent[0], /Before this turn ends, pass this on/);
  assert.doesNotMatch(m.sent[0], /Azure VPN|press|This is yours to fix/);
});

test('three crash reports in an hour or standing together get one notice', async () => {
  for (const together of [false, true]) {
    const m = mac();
    for (let i = 0; i < 3; i += 1) {
      m.windows = together ? [win(1, 'Problem Reporter'), win(2, 'Problem Reporter'), win(3, 'Problem Reporter')] : [win(i + 1, 'Problem Reporter')];
      await m.pass(i * 4);
    }
    await m.pass(20);
    assert.equal(m.sent.length, 1);
    assert.match(m.sent[0], /3 appearances.*crash report window/);
  }
});

test('repeat reports do not re-report an individual or their own members five minutes later', async () => {
  const m = mac({ windows: [win(1, 'SecurityAgent')] });
  await m.pass(0); await m.pass(5);
  assert.equal(m.sent.length, 1);
  m.windows.push(win(2, 'SecurityAgent'), win(3, 'SecurityAgent'));
  await m.pass(7); await m.pass(12); await m.pass(20);
  assert.equal(m.sent.length, 2);
  assert.match(m.sent[1], /2 not previously reported/);
  const together = mac({ windows: [win(1, 'SecurityAgent'), win(2, 'SecurityAgent'), win(3, 'SecurityAgent')] });
  await together.pass(0); await together.pass(5); await together.pass(10);
  assert.equal(together.sent.length, 1);
});

test('a repeat kind resets only after a full quiet day, including across restarted passes', async () => {
  const m = mac();
  const burst = async (at, first) => {
    m.windows = [win(first, 'Problem Reporter'), win(first + 1, 'Problem Reporter'), win(first + 2, 'Problem Reporter')];
    await m.pass(at);
    m.windows = []; await m.pass(at + 2);
  };
  await burst(0, 1);
  await burst(23 * 60, 4);
  await burst(46 * 60, 7);
  assert.equal(m.sent.length, 1, 'each appearance restarts the quiet period');
  await m.pass(71 * 60);
  await burst(72 * 60, 10);
  assert.equal(m.sent.length, 2);
});

test('two appearances and mixed kinds do not trigger repeat reports', async () => {
  const m = mac();
  for (let i = 0; i < 4; i += 1) {
    m.windows = i % 2 ? [] : [win(i + 1, 'Problem Reporter'), win(i + 11, 'SecurityAgent')];
    await m.pass(i * 3);
  }
  assert.equal(m.sent.length, 0);
});

test('a failed repeat report retries as one report, not as individual prompts', async () => {
  const m = mac({ told: false, windows: [win(1, 'SecurityAgent'), win(2, 'SecurityAgent'), win(3, 'SecurityAgent')] });
  await m.pass(0); await m.pass(2);
  assert.equal(m.sent.length, 1);
  m.told = true;
  await m.pass(5); await m.pass(10);
  assert.equal(m.sent.length, 2);
  assert.equal(m.sent[0], m.sent[1]);
});

test('a hold counts brief crash appearances without sending and reports them once released', async () => {
  for (const [release, intervening, stays] of [[6.5, false, false], [70, false, false], [6.5, true, false], [70, false, true]]) {
    const m = mac();
    for (let i = 0; i < 3; i += 1) {
      m.windows = [win(i + 1, 'Problem Reporter')];
      await m.pass(i * 2, { hold: true });
    }
    m.windows = stays ? [win(3, 'Problem Reporter')] : []; await m.pass(6, { hold: true });
    assert.equal(m.sent.length, 0);
    if (intervening) await tellOfPrompts([], async (text) => { m.sent.push(text); return { ok: true }; }, {
      state: m.state, deps: { loginSession: () => 'synthetic-login' }, name: 'mini', now: T0 + 6.25 * MIN,
    });
    await m.pass(release);
    assert.equal(m.sent.length, 1);
    assert.match(m.sent[0], /3 appearances.*crash report window/);
  }
});

test('holding one continuous window cannot manufacture appearances or repeat an accepted individual', async () => {
  for (const accepted of [false, true]) {
    const m = mac({ windows: [win(1, accepted ? 'SecurityAgent' : 'Problem Reporter')] });
    if (accepted) { await m.pass(0); await m.pass(5); }
    for (const min of [6, 8, 10]) await m.pass(min, { hold: true });
    await m.pass(12);
    assert.equal(m.sent.length, accepted ? 1 : 0);
  }
});

test('extended holds retain a repeating kind without inventing a quiet day', async () => {
  for (const intervening of [false, true]) {
    const m = mac({ windows: [win(1, 'Problem Reporter'), win(2, 'Problem Reporter'), win(3, 'Problem Reporter')] });
    await m.pass(0);
    for (const [hour, first] of [[23, 4], [46, 7]]) {
      m.windows = [win(first, 'Problem Reporter'), win(first + 1, 'Problem Reporter'), win(first + 2, 'Problem Reporter')];
      await m.pass(hour * 60, { hold: true });
      m.windows = []; await m.pass(hour * 60 + 2, { hold: true });
      if (intervening && hour === 23) await tellOfPrompts([], async () => assert.fail('the empty check-in stays quiet'), {
        state: m.state, deps: { loginSession: () => 'synthetic-login' }, name: 'mini', now: T0 + 30 * 60 * MIN,
      });
    }
    await m.pass(69 * 60);
    assert.equal(m.sent.length, 1);
  }
});

test('previously accepted window ids can return briefly during a hold without being mistaken for old notices', async () => {
  const m = mac();
  for (const [min, id] of [[0, 1], [70, 2], [140, 3]]) {
    m.windows = [win(id, 'SecurityAgent')]; await m.pass(min); await m.pass(min + 5);
    m.windows = []; await m.pass(min + 7);
  }
  assert.equal(m.sent.length, 3);
  for (const [min, id] of [[220, 1], [224, 2], [228, 3]]) {
    m.windows = [win(id, 'SecurityAgent')]; await m.pass(min, { hold: true });
    m.windows = []; await m.pass(min + 2, { hold: true });
  }
  await m.pass(232);
  assert.equal(m.sent.length, 4);
  assert.match(m.sent[3], /3 appearances.*3 not previously reported/);
});

test('when the windows cannot be read, sign-ins are still counted', async () => {
  const m = mac({ ps: `${APP}\n${session(1)}\n${session(2)}\n${session(3)}`, windows: new Error('no window server') });
  assert.deepEqual((await m.pass(0)).problems, ['no window server']);
  assert.equal(m.sent.length, 1);
});

test('a dry run writes nothing and tells no one', async () => {
  const m = mac({ ps: `${APP}\n${session(1)}\n${session(2)}\n${session(3)}` });
  assert.equal((await m.pass(0, { dryRun: true })).action, 'would-tell');
  assert.deepEqual([m.sent.length, fs.readdirSync(m.state)], [0, []]);
});

test('names hold no argument, and an opener that has ended is said to have', () => {
  assert.equal(nameOf('/opt/bin/agency mcp kusto --service-uri https://x').name, 'agency mcp kusto');
  assert.equal(nameOf('node /Users/a/secret-place/sync.mjs --key abc').name, 'sync.mjs');
  const ps = parsePs(`50 1 00:20 ${AUTH}\n60 1 01:00 node --token abc\n61 60 00:20 ${AUTH}`);
  assert.equal(openerOf(50, ps).key, 'unknown');
  assert.equal(openerOf(61, ps).by, 'node');
  assert.equal(signIn(AUTH.replace('--mode web', '--mode iwa')), null);
  assert.equal(signIn('az login --service-principal -u x -p y'), null);
  assert.equal(signIn('/opt/az/bin/python3 -Im azure.cli login').tool, 'az login');
  assert.match(askers({ log: 'displaying keychain prompt for /usr/bin/security(61)', procs: parsePs('70 1 01:00 /Applications/Foo.app/Contents/MacOS/foo\n61 70 00:01 /usr/bin/security find') }).SecurityAgent[0], /^security \(run by `Foo`\)$/);
});

test('a Python job is named by its script and its launchd job, not as an app; a folder with a space keeps the name', () => {
  const jobs = new Map([[700, 'com.me.sync']]);
  for (const py of ['/opt/homebrew/Cellar/python@3.14/3.14.0/Frameworks/Python.framework/Versions/3.14/Resources/Python.app/Contents/MacOS/Python', '/Applications/Xcode.app/Contents/Developer/Library/Frameworks/Python3.framework/Versions/3.9/Resources/Python.app/Contents/MacOS/Python']) {
    const o = openerOf(800, parsePs(`700 1 02:00 ${py} /Users/a/Library/Application Support/x/sync.py --token abc\n800 700 00:30 ${AUTH}`), jobs);
    assert.deepEqual([o.by, o.app, o.job], ['sync.py', null, 'com.me.sync']);
  }
  assert.equal(nameOf('/Users/a/Library/Application Support/Foo/bin/foo-agent --k v').name, 'foo-agent');
  assert.equal(nameOf('/Applications/GitHub Copilot.app/Contents/MacOS/github').app, 'GitHub Copilot');
  assert.equal(nameOf('/x/agency copilot --copilot-path=/Applications/Foo.app/Contents/x').name, 'agency copilot');
});

test('windows that cannot be read are said so in the status, not shown as none', async () => {
  const m = mac({ windows: new Error('no window server') });
  await m.pass(0); await m.pass(5);
  assert.match(renderPrompts(readPrompts(m.state, T0 + 5 * MIN)), /could not be read since .*no window server/);
  m.windows = []; await m.pass(10);
  assert.match(renderPrompts(readPrompts(m.state, T0 + 10 * MIN)), /none on the screen; no sign-ins waiting at \d\d:\d\d$/);
});

test('while the app may be freezing, sign-ins are counted but nothing slow runs; the report follows', async () => {
  const m = mac({ ps: `${APP}\n${session(1)}\n${session(2)}\n${session(3)}` });
  assert.equal((await m.pass(0, { hold: true })).action, 'held');
  assert.deepEqual([m.sent.length, m.logReads], [0, 0]);
  m.ps = ''; await m.pass(0.5);
  assert.equal(m.sent.length, 1);
});

test('a pile does not schedule a duplicate aggregate report', async () => {
  const m = mac({ windows: [win(1, 'SecurityAgent'), win(2, 'Single Sign-On'), win(3, 'Problem Reporter')] });
  await m.pass(0); await m.pass(2);
  assert.deepEqual([m.logReads, m.sent.length], [0, 0]);
  await m.pass(2.5);
  assert.deepEqual([m.logReads, m.sent.length], [0, 0]);
  await m.pass(6);
  assert.equal(m.sent.length, 1);
  await m.pass(6.5);
  assert.equal(m.sent.length, 2);
  await m.pass(12);
  assert.equal(m.sent.length, 2);
});

test('the status shows the prompts on the screen now: closed ones are gone, a new one is named with what it asks for', async () => {
  const m = mac({ windows: [{ id: 1, owner: 'UserNotificationCenter', width: 410 }] });
  await m.pass(0);
  const now = async (windows, words = async () => ({})) => renderPrompts(await readPromptsNow(m.state, { windows, boxes: async (owners) => Object.fromEntries(Object.entries(await words(owners)).map(([id, said]) => [id, { words: said, buttons: ['Allow', 'Deny'], others: 0 }])) }));
  assert.match(await now(async () => [{ id: 1, owner: 'UserNotificationCenter', width: 410 }]), /1 on the screen \(a system prompt, UserNotificationCenter, since \d\d:\d\d\)/);
  const later = await now(async () => [{ id: 2, owner: 'universalAccessAuthWarn', title: 'Screen Recording', width: 461 }]);
  assert.match(later, /1 on the screen \(a privacy permission prompt for Screen Recording, universalAccessAuthWarn, new\)/);
  assert.doesNotMatch(later, /UserNotificationCenter/);
  const two = async () => [{ id: 2, owner: 'universalAccessAuthWarn', width: 461 }, { id: 3, owner: 'UserNotificationCenter', width: 410 }];
  const said = await now(two, async (owners) => { assert.deepEqual(owners, ['universalAccessAuthWarn', 'UserNotificationCenter']); return { 3: ['Allow “Tool” to find devices on local networks?', 'More.'], 2: ['Screen Recording', '“Tool” would like to record this computer’s screen and audio.'] }; });
  assert.match(said, /\n  it says: “Tool” would like to record this computer’s screen and audio\.\n  it says: Allow “Tool” to find devices on local networks\?/);
  assert.match(await now(two, async () => { throw new Error('not allowed'); }), /2 on the screen[^\n]*$/, 'without the words, the prompts are still listed');
  assert.match(await now(async () => []), /none on the screen/);
  assert.match(await now(async () => { throw new Error('no window server'); }), /1 on the screen/, 'the last look stands');
});

// One keychain prompt that came at T0, looked at `min` minutes later. `ps` is what runs then, `last` what runs right before the press.
function box({ log = 'securityd[1] displaying keychain prompt for /usr/bin/security(61)', ps = '', last = null, says = {}, closes = true, names = {}, buttons = ['Always Allow', 'Deny', 'Allow'], up = [{ key: 'SecurityAgent 1', owner: 'SecurityAgent', at: new Date(T0).toISOString() }] } = {}) {
  const b = { log, ps, last, says, closes, up, pressed: [], ranges: [], logged: [], open: up.map((w) => Number(w.key.split(' ')[1])) }; // `names` is the program each prompt says is asking
  const deps = { log: async (range) => { b.ranges.push(range); return b.log; }, programs: async () => b.ps, windows: async () => { if (b.blind) throw new Error('no window server'); return b.open.map((id) => win(id, 'SecurityAgent')); },
    deny: async (id, by) => {
      const no = whyNotDeny({ texts: ['An icon', `\u201c${names[id] || 'security'}\u201d wants to use your confidential information stored in "x" in your keychain.`], buttons, names: by, ps: b.last ?? b.ps });
      if (no) return { no };
      b.pressed.push(id);
      if (b.closes) b.open = b.open.filter((x) => x !== id);
      return b.says;
    } };
  b.look = async (min) => { b.up = JSON.parse(JSON.stringify(await closeAbandoned(b.up, { deps, now: T0 + min * MIN, log: (l) => b.logged.push(l) }))); return b.up.length; };
  return b;
}
// One line of ps as macOS prints it: the program's real name, cut at 16 letters, then what it calls itself.
const runs = (pid, age, comm, real = path.basename(comm)) => `${String(pid).padStart(5)} ${age.padStart(11)} ${real.slice(0, 16).padEnd(16)} ${comm}`;
const SEC = '/usr/bin/security';
const staysOpen = async (o, why) => { const b = box(o); assert.equal(await b.look(3), b.open.length); assert.deepEqual([b.open.length, b.pressed], [b.up.length, []]); if (why) assert.match(b.logged.join('\n'), why); else assert.deepEqual(b.logged, []); return b; };

test('a keychain prompt closes by itself once the program that asked has ended, and stays while it runs', async () => {
  const b = box({ ps: runs(61, '01:10', SEC) });
  for (let i = 1; i < 9; i += 1) assert.equal(await b.look(i), 1);
  assert.deepEqual([b.pressed, b.ranges], [[], [{ from: T0 - 2 * MIN, to: T0 + 5000 }, { from: T0 - 60 * MIN, to: T0 + 5000, timeoutMs: 60000 }]], 'the log is read once around it, and once further back');
  assert.deepEqual(b.logged, ['left the keychain prompt 1 open: security (61) asked, and it or another copy of it is still running'], 'said once');
  b.ps = runs(61, '00:10', '/bin/another'); // its number, taken by a program that started since
  assert.equal(await b.look(9), 0);
  assert.deepEqual(b.pressed, [1]);
  assert.match(b.logged.at(-1), /^closed the keychain prompt 1, up since .*: security \(61\) asked and has ended, so Deny was pressed$/);
});

test('a keychain prompt stays when who asked is not certain, and another kind is never touched', async () => {
  await staysOpen({ log: null }, /could not be read/);
  await staysOpen({ log: '' }, /does not say who asked/);
  await staysOpen({ names: { 1: 'codesign' } }, /does not name it/);
  await staysOpen({ buttons: ['OK', 'Cancel'] }, /no Deny button/);
  await staysOpen({ log: asks('/Applications/Foo Bar.app/Contents/MacOS/foo', 5), ps: runs(70, '09:00', '/Applications/Foo Bar.app/Contents/Helpers/other') }, /Foo Bar \(5\) asked, and it or another copy/);
  await staysOpen({ ps: runs(61, '02:56', 'renamed') }, /still running/); // started after the prompt was first seen, in the time the log covers
  await staysOpen({ up: [{ key: 'SecurityAgent 1', owner: 'SecurityAgent', at: new Date(T0).toISOString(), earlier: true }] }, /before Housesitter looked/);
  for (const owner of ['universalAccessAuthWarn', 'UserNotificationCenter']) await staysOpen({ up: [{ key: `${owner} 1`, owner, at: new Date(T0).toISOString() }] });
  const fresh = box(); await fresh.look(0.2); assert.deepEqual([fresh.pressed, fresh.ranges], [[], []], 'its line may not be in the log yet');
});

// Who asked for prompt 1 stands far back in the log. `near` is what the log around the prompt says.
const held = ({ near = '', far = asks(SEC, 61), ...o } = {}) => { const b = box(o); Object.defineProperty(b, 'log', { get: () => (b.ranges.at(-1).from > T0 - 5 * MIN ? near : far) }); return b; };
const hours = (b) => b.ranges.filter((r) => r.from < T0 - 5 * MIN).length;

test('a keychain prompt that macOS held back closes once its program has ended, though it asked long before', async () => {
  for (const o of [{}, { near: asks('/usr/bin/codesign', 70), far: `${asks(SEC, 61)}\n${asks('/usr/bin/codesign', 70)}` }]) {
    for (const ps of ['', runs(70, '01:20', '/usr/bin/codesign')]) { const b = held({ ...o, ps }); await b.look(1); assert.equal(await b.look(3), 0); assert.deepEqual(b.pressed, [1]); }
    const b = held({ ...o, ps: runs(61, '06:00', SEC) }); for (let i = 1; i < 9; i += 1) assert.equal(await b.look(i), 1);
    assert.deepEqual([b.pressed, hours(b)], [[], 1]); assert.match(b.logged.at(-1), o.near ? /does not name it/ : /still running/);
  }
});

test('the slow look an hour back is taken once, for one prompt at a check-in, and a failed one is said and tried ever less often', async () => {
  const nobody = held({ far: '' }); for (let i = 1; i < 200; i += 1) await nobody.look(i);
  assert.equal(hours(nobody), 1); assert.equal(nobody.ranges.length, 2); assert.deepEqual(nobody.logged, ["left the keychain prompt 1 open: macOS's log does not say who asked"]);
  const two = held({ far: '', up: TWO }); await two.look(1); await two.look(2); assert.equal(hours(two), 1); await two.look(3); assert.equal(hours(two), 2);
  const failed = held({ far: null }); for (let i = 1; i < 61; i += 1) await failed.look(i);
  assert.ok(hours(failed) > 2 && hours(failed) < 12, String(hours(failed))); assert.ok(failed.logged.some((l) => /could not be read/.test(l))); assert.deepEqual(failed.pressed, []);
});

const TWO = [1, 2].map((id) => ({ key: `SecurityAgent ${id}`, owner: 'SecurityAgent', at: new Date(T0).toISOString() }));
const asks = (path_, pid) => `securityd[1] displaying keychain prompt for ${path_}(${pid})`;

test('of two keychain prompts only the one the ended program asked for closes, and both stay when they cannot be told apart', async () => {
  const two = { up: TWO, log: `${asks(SEC, 61)}\n${asks('/usr/bin/codesign', 70)}`, ps: runs(70, '03:10', '/usr/bin/codesign'), names: { 1: 'security', 2: 'codesign' } };
  const b = box(two); assert.equal(await b.look(3), 1); assert.deepEqual([b.open, b.pressed], [[2], [1]]); assert.match(b.logged.join('\n'), /closed the keychain prompt 1.*\n.*\nleft the keychain prompt 2 open: .*does not name it/);
  // Both say "security", and one of the two that asked still runs. A copy elsewhere shows the same name.
  for (const other of [SEC, '/opt/x/security']) {
    const same = await staysOpen({ ...two, log: `${asks(SEC, 61)}\n${asks(other, 70)}`, ps: runs(70, '03:10', other), names: { 1: 'security', 2: 'security' } }, /still running/);
    const sent = []; await tellOfPrompts(same.up, async (t) => { sent.push(t); return { ok: true }; }, { name: 'mini', deps: { words: async () => null, log: async () => '', ps: async () => '', jobs: async () => new Map() }, now: T0 + 6 * MIN });
    assert.match(sent.join(), /2 prompts are waiting/);
  }
});

test('a keychain prompt stays when its program has started again, whatever it calls itself, up to the moment of the press', async () => {
  await staysOpen({ ps: runs(90, '01:00', SEC) }, /still running/);
  await staysOpen({ last: runs(90, '00:01', SEC) }, /has just started again/);
  const node = { log: asks('/opt/homebrew/Cellar/node/22/bin/node', 61), names: { 1: 'node' } };
  await staysOpen({ ...node, ps: runs(90, '01:00', 'npm', 'node') }, /still running/);
  await staysOpen({ ...node, last: runs(90, '00:01', 'npm', 'node') }, /has just started again/);
  await staysOpen({ log: asks('/Applications/Café.app/Contents/MacOS/Café', 61), names: { 1: 'Café' }, ps: runs(90, '01:00', '/Applications/CafM-CM-).app/Contents/MacOS/CafM-CM-)') }, /could be missed/);
  await staysOpen({ log: asks('/Applications/Docker (1).app/Contents/MacOS/com.docker.backend', 61), names: { 1: 'Docker' }, ps: runs(61, '03:10', '/Applications/Docker (1).app/Contents/MacOS/com.docker.backend') }, /still running/);
  await staysOpen({ log: asks('/Applications/Docker (1).app/Contents/MacOS/com.docker.backend', 61), names: { 1: 'Docker' } }, /not certain/);
  await staysOpen({ ps: runs(90, '01:00', '/USR/BIN/SECURITY') }, /still running/);
  await staysOpen({ last: runs(90, '00:01', '/USR/BIN/SECURITY') }, /has just started again/);
  await staysOpen({ log: asks('/opt/bin/a-name-longer-than-sixteen', 61), ps: runs(90, '01:00', 'x', 'a-name-longer-than-sixteen') }, /still running/);
});

test('a keychain prompt that Deny could not close stays for the agent, and is tried ever less often', async () => {
  for (const [o, why] of [[{ says: null, closes: false }, /Accessibility/], [{ says: { no: 'its window could not be found' }, closes: false }, /could not be found/], [{ closes: false }, /did not close/]]) {
    const b = box(o), sent = [];
    for (let i = 1; i < 120; i += 1) {
      assert.equal(await b.look(i), 1);
      b.up = await tellOfPrompts(b.up, async (t) => { sent.push(t); return { ok: true }; }, { name: 'mini', deps: { words: async () => null, log: async () => '', ps: async () => '', jobs: async () => new Map() }, now: T0 + i * MIN });
    }
    assert.ok(b.pressed.length > 1 && b.pressed.length < 15, `${b.pressed.length} tries: each can open a tab in Orca`);
    assert.equal(b.logged.length, 2); assert.match(b.logged[0], /^looking to press Deny/); assert.match(b.logged[1], why);
    assert.equal(sent.length, 1); assert.match(sent[0], b.says?.no || !b.says ? /has changed nothing about this prompt, and/ : /pressed Deny on .* did not close/);
    assert.equal(b.ranges.length, 2, 'telling the agent keeps who asked');
  }
});

test('the log and the notice never claim what is not known about a press', async () => {
  const lost = { no: 'the script that presses Deny gave no answer', unsure: true };
  const gone = async (says) => { const b = box({ says }); assert.equal(await b.look(2), 0); return b.logged.at(-1); };
  assert.match(await gone(lost), /^the keychain prompt 1 is gone .* not known$/);
  for (const says of [null, { no: 'the prompt does not name it' }]) assert.match(await gone(says), /went away without Housesitter pressing anything$/);
  const later = box({ closes: false }); await later.look(2); later.open = []; later.says = { no: 'its window could not be found' };
  assert.equal(await later.look(20), 0); assert.match(later.logged.at(-1), /is gone since Housesitter first looked to press Deny, .* not known$/, 'an earlier press');
  for (const [says, told] of [[{}, /looked to press Deny on .* can't tell whether it did/], [lost, /looked to press Deny on .* can't tell whether it did/], [null, /has changed nothing about this prompt/]]) {
    const b = box({ says }), sent = []; b.blind = true;
    assert.equal(await b.look(2), 1); assert.match(b.logged.at(-1), /could not be read$/);
    await tellOfPrompts(b.up, async (t) => { sent.push(t); return { ok: true }; }, { name: 'mini', deps: { words: async () => null, log: async () => '', ps: async () => '', jobs: async () => new Map() }, now: T0 + 6 * MIN });
    assert.match(sent.join(), told);
  }
});

// .github/workflows/prompts.yml runs this: a made-up item in a keychain of its own, and the prompt macOS really draws for it.
test('a real Mac: a keychain prompt stays while its program runs and closes once it has ended', { skip: !process.env.REAL_PROMPT && 'set REAL_PROMPT=1 on a Mac nobody uses' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-keychain-')), chain = path.join(dir, 't.keychain-db'), sec = (...a) => execFileSync('/usr/bin/security', a, { stdio: 'pipe' });
  const deps = realDeps({ state: dir }), logged = [], wait = (s) => new Promise((ok) => { setTimeout(ok, s * 1000); });
  sec('create-keychain', '-p', 'made-up', chain); sec('unlock-keychain', '-p', 'made-up', chain); sec('add-generic-password', '-a', 'a', '-s', 'housesitter-test', '-w', 'made-up', '-T', '', chain);
  const asker = spawn('/usr/bin/security', ['find-generic-password', '-s', 'housesitter-test', '-w', chain], { stdio: 'ignore' }), ended = new Promise((ok) => { asker.once('exit', ok); });
  let up = [], second;
  const look = async () => { ({ up } = await openPrompts(up, { ...deps, looked: [] })); up = await closeAbandoned(up, { deps, log: (l) => { console.log(l); logged.push(l); } }); };
  try {
    for (let i = 0; i < 30 && !up.length; i += 1) { await wait(2); await look(); }
    assert.equal(up.length, 1, 'macOS drew the prompt'); console.log('it says:', JSON.stringify(await deps.words(['SecurityAgent'])));
    await wait(35); await look();
    assert.equal(up.length, 1); assert.equal(asker.exitCode, null, 'the prompt was not answered'); assert.match(logged.join('\n'), /security \(\d+\) asked, and it or another copy of it is still running/);
    asker.kill('SIGKILL'); await ended; await wait(3);
    assert.equal((await openPrompts(up, { ...deps, looked: [] })).up.length, 1, 'macOS leaves it up');
    const box1 = Number(up[0].key.split(' ')[1]);
    second = spawn('/usr/bin/security', ['find-generic-password', '-s', 'housesitter-test', '-w', chain], { stdio: 'ignore' }); await wait(5);
    assert.deepEqual(await deps.deny(box1, ['security']), { no: 'it has just started again' }, 'the last look, right before the press');
    await look(); assert.equal(second.exitCode, null); assert.ok(up.some((w) => w.key === `SecurityAgent ${box1}`)); console.log('with a second asker:', JSON.stringify(up));
    await wait(130); second.kill('SIGKILL'); // so it asked longer before its prompt than the first look at the log goes back
    // macOS holds the second one's prompt back and draws it once the first has closed. Nobody waits for that one either.
    for (let i = 0, none = 0; i < 40 && none < 2; i += 1) { await wait(5); await look(); none = up.length ? 0 : none + 1; }
    assert.deepEqual(up, []); assert.match(logged.join('\n'), new RegExp(`^closed the keychain prompt ${box1}, `, 'm'));
    assert.equal(logged.filter((l) => /^closed the keychain prompt /.test(l)).length, 2, 'the one macOS held back closed too');
  } finally { asker.kill('SIGKILL'); second?.kill('SIGKILL'); try { sec('delete-keychain', chain); } catch { /* a runner */ } fs.rmSync(dir, { recursive: true, force: true }); }
});
