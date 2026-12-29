// The recovery jobs: the retired health-watch job is unloaded and removed, and --status points at Shepherd's watch.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AGENTS, agentPath, agentPlist, installAgent, KEEP_AWAKE, readRecovery, realTell, recoveryLine, renderRecovery, retireAgents, RETIRED, startTurn, withoutMessages } from '../src/recovery.mjs';

test('the calendar check is installed at login and by the clock, since launchd holds interval jobs until a login finishes', () => {
  const a = AGENTS.calendar;
  const plist = agentPlist({ ...a, program: ['node', 'housesitter', ...a.args], log: '/tmp/calendar.log' });
  assert.match(plist, /<key>RunAtLoad<\/key><true\/>/);
  assert.doesNotMatch(plist, /StartInterval/);
  assert.equal(plist.match(/<dict><key>Minute<\/key><integer>\d+<\/integer><\/dict>/g).length, 12);
  assert.match(plist, /<string>--calendar-jobs<\/string>/);
});

test('the retired health-watch job is unloaded and its plist removed; nothing else is touched', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-retire-'));
  const label = RETIRED[0];
  fs.mkdirSync(path.dirname(agentPath(label, home)), { recursive: true });
  fs.writeFileSync(agentPath(label, home), '<plist/>');
  const calls = [];
  const out = await retireAgents({ home, uid: 501, launchctl: async (a) => { calls.push(a.join(' ')); return { code: 0, stderr: '' }; } });
  assert.deepEqual(out.map((r) => [r.label, r.ok]), [[label, true]]);
  assert.deepEqual(calls, [`bootout gui/501/${label}`]);
  assert.equal(fs.existsSync(agentPath(label, home)), false);
  assert.deepEqual(await retireAgents({ home, launchctl: async () => ({ code: 0, stderr: '' }) }), [], 'a machine without it has nothing to retire');
  assert.equal(AGENTS.health, undefined, 'the installable agents no longer include it');
  fs.rmSync(home, { recursive: true, force: true });
});

test('--status says the six-hour watch is Shepherd\'s and where to see it', () => {
  const text = renderRecovery({ beat_at: null, incidents: [] });
  assert.match(text, /health watch: Shepherd's; `shepherd watch --status`/);
});

test('recovery status exposes calendar reports and accepted kickstarts', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-calendar-status-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const log = path.join(dir, 'calendar-jobs', 'decisions.jsonl');
  fs.mkdirSync(path.dirname(log));
  fs.writeFileSync(log, [
    { at: '2026-12-22T11:08:00Z', label: 'com.example', action: 'report', reason: 'no timestamped evidence' },
    { at: '2026-12-22T11:08:00Z', label: 'com.other', fire_at: '2026-12-22T06:30:00Z', action: 'attempting', reason: 'kickstart not yet confirmed' },
    { at: '2026-12-22T11:08:00Z', label: 'com.other', fire_at: '2026-12-22T06:30:00Z', action: 'kicked', reason: 'kickstart accepted; execution not verified' },
    { at: '2026-12-22T11:08:00Z', label: 'com.pending', fire_at: '2026-12-22T06:30:00Z', action: 'attempting', reason: 'kickstart not yet confirmed' },
  ].map(JSON.stringify).join('\n') + '\n');
  const status = readRecovery(dir);
  assert.equal(status.calendar.length, 3);
  assert.match(renderRecovery(status), /com\.example: no timestamped evidence/);
  assert.match(renderRecovery(status), /com\.other: kickstart accepted; execution not verified/);
  assert.match(renderRecovery(status), /com\.pending: kickstart not yet confirmed/);
});

test('installAgent leaves a label in launchd_disabled alone', async () => {
  const calls = [];
  const r = await installAgent({ label: 'x.held', program: ['n'], env: {}, every: 60, logName: 'x.log', home: fs.mkdtempSync(path.join(os.tmpdir(), 'hs-held-')), launchctl: async (a) => { calls.push(a); return { code: 0, stderr: '' }; }, held: ['x.held'] });
  assert.equal(r.held, true); assert.equal(calls.length, 0); assert.equal(fs.existsSync(r.plist), false);
});

test('keep-awake holds the Mac awake unless it is listed as off, and then it says so and unloads itself', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keep awake-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = path.join(dir, 'config.json'), put = (name, text) => fs.writeFileSync(path.join(dir, name), text, { mode: 0o755 });
  for (const name of ['launchctl', 'caffeinate']) put(name, `#!/bin/sh\necho ${name} "$@"\n`);
  if (process.platform !== 'darwin') put('plutil', `#!${process.execPath}\nconst v = JSON.parse(require('fs').readFileSync(process.argv.at(-1), 'utf8'))[process.argv[3]];\nif (!v) process.exit(1);\nprocess.stdout.write(JSON.stringify(v));\n`);
  const start = (text) => {
    if (text === null) fs.rmSync(config, { force: true }); else fs.writeFileSync(config, text);
    return spawnSync(KEEP_AWAKE.program[0], KEEP_AWAKE.program.slice(1), { encoding: 'utf8', env: { PATH: `${dir}:/usr/bin:/bin`, HOUSESITTER_CONFIG: config } }).stdout;
  };
  const list = (...labels) => JSON.stringify({ launchd_disabled: labels });
  for (const on of [null, '{}', list(), list('com.example.job', `${KEEP_AWAKE.label}-2`), '{ "launchd_disabled": [']) assert.equal(start(on), 'caffeinate -imsu\n', String(on));
  assert.match(start(list('com.example.job', KEEP_AWAKE.label)), new RegExp(`^\\S+Z ${KEEP_AWAKE.label} is listed under launchd_disabled in .*config\\.json, so it did nothing\\nlaunchctl bootout gui/\\d+/${KEEP_AWAKE.label}\\n$`));
});

test('installAgent loads a job that was mid-run once launchd has let go of it', async () => {
  let refusals = 3;
  const launchctl = async (a) => (a[0] === 'bootstrap' && refusals-- > 0 ? { code: 5, stderr: 'Bootstrap failed: 5: Input/output error' } : { code: 0, stdout: '', stderr: '' });
  const r = await installAgent({ label: 'x.busy', program: ['n'], env: {}, every: 60, logName: 'x.log', home: fs.mkdtempSync(path.join(os.tmpdir(), 'hs-busy-')), uid: 1, launchctl, held: [], sleep: async () => {} });
  assert.deepEqual([r.ok, refusals], [true, -1]);
});

test('installAgent leaves a job switched off with launchctl alone, and any other installer inherits that', async () => {
  const calls = [];
  const launchctl = async (a) => { calls.push(a[0]); return { code: 0, stdout: '\t"x.off" => disabled\n\t"x.on" => enabled\n', stderr: '' }; };
  const install = (label) => installAgent({ label, program: ['n'], env: {}, every: 60, logName: 'x.log', home: fs.mkdtempSync(path.join(os.tmpdir(), 'hs-off-')), uid: 1, launchctl, held: [] });
  const r = await install('x.off');
  assert.equal(r.held, true); assert.equal(fs.existsSync(r.plist), false); assert.deepEqual(calls, ['print-disabled']);
  assert.equal((await install('x.on')).held, undefined);
});

test('recoveryLine tells the truth about a held label instead of claiming it was loaded', () => {
  // The bug: a held label (installAgent returned { held: true }) was rendered as
  // "installed ... and loaded it", so --install-recovery looked like it brought
  // heartbeat back when it had correctly skipped it.
  const held = recoveryLine({ held: true, ok: true, label: 'bot.ouro.housesitter.heartbeat', plist: '/p/heartbeat.plist', skipped: 'bot.ouro.housesitter.heartbeat is off on purpose (launchd_disabled)' });
  assert.match(held, /held off/);
  assert.match(held, /launchd_disabled/);
  assert.doesNotMatch(held, /loaded it/);
  // A real install still reads as before.
  assert.equal(recoveryLine({ ok: true, label: 'x.y', plist: '/p/x.plist' }), 'installed /p/x.plist and loaded it (x.y)');
  // dry-run and failure unchanged; held is checked before dry_run (a held label has no dry_run flag).
  assert.equal(recoveryLine({ dry_run: true, plist: '/p/x.plist' }), 'would write /p/x.plist and load it');
  assert.match(recoveryLine({ ok: false, label: 'x.y', error: 'boom' }), /✗ x\.y:.*boom/);
  assert.equal(recoveryLine({ plist: '/p/x.plist' }, { uninstall: true }), 'removed /p/x.plist');
});

test('a config that cannot be read does not stop a job from building its door to the agent', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-tell-'));
  t.after(() => { delete process.env.HOUSESITTER_CONFIG; fs.rmSync(dir, { recursive: true, force: true }); });
  process.env.HOUSESITTER_CONFIG = path.join(dir, 'config.json');
  fs.writeFileSync(process.env.HOUSESITTER_CONFIG, '{"agent": "slugger",');
  assert.doesNotThrow(() => realTell({ state: dir, home: dir }));
});

test('a job whose PATH has no node still reaches the agent, whose CLI starts node by name', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-tell-')), PATH = process.env.PATH;
  t.after(() => { process.env.PATH = PATH; delete process.env.HOUSESITTER_OURO; fs.rmSync(home, { recursive: true, force: true }); });
  process.env.HOUSESITTER_OURO = path.join(home, 'ouro');
  fs.writeFileSync(process.env.HOUSESITTER_OURO, '#!/bin/sh\nexec node -e 0\n', { mode: 0o755 });
  process.env.PATH = home;
  assert.deepEqual(await realTell({ state: home, home, agent: 'ouroboros' })('one'), { ok: true, error: null });
});

test('a message to an agent on ouro-v2 is sent as a turn; a turn that cannot start is logged as not sent', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-tell-')), state = path.join(home, 'state');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const script = (rel, body) => { const f = path.join(home, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, `#!/bin/sh\n${body}\n`, { mode: 0o755 }); return f; };
  process.env.HOUSESITTER_OURO = script('ouro', 'echo "ouroboros runs on ouro-v2, which does not read this queue" >&2; exit 1');
  t.after(() => { delete process.env.HOUSESITTER_OURO; });
  const receipt = path.join(home, 'accepted');
  const tell = realTell({ state, home, agent: 'ouroboros', has: () => fs.existsSync(receipt) });
  assert.equal((await tell('one')).ok, false, 'ouro-v2 is missing');
  script('.local/bin/ouro-v2', `echo "args: $*"; touch '${receipt}'`);
  assert.equal((await tell('two')).ok, true);
  assert.match(fs.readFileSync(path.join(state, 'told-replies.log'), 'utf8'), /args: run-turn --bundle .*ouroboros\.ouro --session housesitter --message two\n\nThis is a notice: reply in one line, take no action\. --inbound-key housesitter-notice:[0-9a-f-]+ --why /);
  fs.unlinkSync(receipt);
  script('.local/bin/ouro-v2', 'echo "no credential" >&2; exit 2');
  assert.deepEqual(await tell('three'), { ok: false, error: 'no credential' });
  assert.deepEqual(fs.readFileSync(path.join(state, 'told.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l).ok), [false, true, false]);
  await realTell({ state, home: path.join(state, 'nobody'), agent: 'sam' })('the private words', { logged: 'without them' });
  const kept = fs.readFileSync(path.join(state, 'told.log'), 'utf8');
  assert.match(kept, /without them/);
  assert.doesNotMatch(kept, /private words/);
});

// Every way out: both streams, sent or failed, over the old queue and as a turn. The recipient says the made-up words back.
test("no log keeps a private message's words, even when the agent repeats them in its reply or its error", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-tell-'));
  t.after(() => { delete process.env.HOUSESITTER_OURO; fs.rmSync(home, { recursive: true, force: true }); });
  const script = (rel, body) => { const f = path.join(home, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, `#!/bin/sh\n${body}\n`, { mode: 0o755 }); return f; };
  const WORDS = 'purple walrus', text = `a prompt says: ${WORDS}`, logged = 'a prompt says: (not kept here)', echo = `echo "$*"; echo "$*" >&2`;
  let n = 0;
  for (const v2 of [false, true]) {
    for (const code of [0, 3]) {
      process.env.HOUSESITTER_OURO = script('ouro', v2 ? `${echo}; echo "it runs on ouro-v2" >&2; exit 1` : `${echo}; exit ${code}`);
      const state = path.join(home, `state${n += 1}`), receipt = path.join(home, `accepted${n}`);
      script('.local/bin/ouro-v2', `${echo}; ${code === 0 ? `touch '${receipt}'; ` : ''}exit ${code}`);
      const r = await realTell({ state, home, agent: 'sam', has: () => fs.existsSync(receipt) })(text, { logged });
      assert.deepEqual(r, code ? { ok: false, error: v2 ? 'no receipt from ouro-v2 (exit 3)' : 'ouro msg exited 3' } : { ok: true, error: null });
      const files = fs.readdirSync(state, { recursive: true, withFileTypes: true });
      const kept = files.filter((f) => f.isFile()).map((f) => fs.readFileSync(path.join(f.parentPath, f.name), 'utf8')).join('');
      assert.doesNotMatch(kept, /walrus/, `${v2 ? 'a turn' : 'the queue'}, exit ${code}: ${files}`);
      assert.match(kept, /not kept here/);
      if (code) assert.match(kept, /exit(?:ed)? 3/, 'the log still says it failed');
    }
  }
  // Said to be private with no words in it: the agent may have read them off the screen. Its conversation is kept apart from
  // the ordinary one, whose replies are kept.
  const said = path.join(home, 'said');
  script('.local/bin/ouro-v2', `case "$*" in *"--session housesitter "*) exit 0;; esac; ${echo}; exit 3`);
  process.env.HOUSESITTER_OURO = script('ouro', 'echo "it runs on ouro-v2" >&2; exit 1');
  assert.deepEqual(await realTell({ state: said, home, agent: 'sam' })('look at the screen', { quiet: true }), { ok: false, error: 'no receipt from ouro-v2 (exit 3)' });
  assert.deepEqual(fs.readdirSync(said), ['pending-notices', 'told.log']);
  // One still running after the wait says nothing later either. An ordinary message's reply and error are kept, as before.
  script('.local/bin/ouro-v2', `sleep 1; ${echo}`);
  const slow = path.join(home, 'slow');
  assert.deepEqual(await startTurn({ agent: 'sam', text, state: slow, home, waitMs: 50, quiet: true }), { code: 0, stderr: 'the turn was still running' });
  await new Promise((res) => { setTimeout(res, 1500); });
  assert.deepEqual(fs.readdirSync(slow), []);
  script('.local/bin/ouro-v2', `${echo}; exit 3`);
  assert.match((await realTell({ state: slow, home, agent: 'sam' })('all fine')).error, /all fine/);
  assert.match(fs.readFileSync(path.join(slow, 'told-replies.log'), 'utf8'), /all fine/);
});

test('a process list keeps no message that is on its way to the agent', () => {
  const ps = ['  PID  PPID STAT COMMAND', '   10     1 S    /usr/bin/node /x/ouro msg --to sam --why it reports a prompt says: purple walrus', '   11     1 S    /x/ouro-v2 run-turn --bundle /b/sam.ouro --session s --message a prompt', '- purple walrus', '   12     1 R    /Applications/Example.app/Contents/MacOS/example --flag', ''].join('\n');
  const kept = withoutMessages(ps);
  assert.doesNotMatch(kept, /walrus/);
  assert.deepEqual(kept.split('\n').map((l) => l.trim().split(/\s+/)[0]), ['PID', '10', '11', '12', '']);
  assert.match(kept, /example --flag/);
});

test('a turn that ends after the wait is left alone, even when its log is gone by then', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-tell-')), bin = path.join(home, 'turn'), state = path.join(home, 'state');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.writeFileSync(bin, '#!/bin/sh\nsleep 1; exit 3\n', { mode: 0o755 });
  assert.equal((await startTurn({ agent: 'sam', text: 'x', state, home, bin, waitMs: 50 })).code, 0);
  fs.rmSync(state, { recursive: true });
  await new Promise((res) => { setTimeout(res, 1500); }); // reading the log now would throw outside any test
});
