// The recovery jobs: the retired health-watch job is unloaded and removed, and --status points at Shepherd's watch.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AGENTS, agentPath, agentPlist, installAgent, readRecovery, realTell, recoveryLine, renderRecovery, retireAgents, RETIRED } from '../src/recovery.mjs';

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
  const tell = realTell({ state, home, agent: 'ouroboros' });
  assert.equal((await tell('one')).ok, false, 'ouro-v2 is missing');
  script('.local/bin/ouro-v2', 'echo "args: $*"');
  assert.equal((await tell('two')).ok, true);
  assert.match(fs.readFileSync(path.join(state, 'told-replies.log'), 'utf8'), /args: run-turn --bundle .*ouroboros\.ouro --session housesitter --message two\n\nThis is a notice: reply in one line, take no action\.\n$/);
  script('.local/bin/ouro-v2', 'echo "no credential" >&2; exit 2');
  assert.deepEqual(await tell('three'), { ok: false, error: 'no credential' });
  assert.deepEqual(fs.readFileSync(path.join(state, 'told.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l).ok), [false, true, false]);
  await realTell({ state, home: path.join(state, 'nobody'), agent: 'sam' })('the private words', { logged: 'without them' });
  const kept = fs.readFileSync(path.join(state, 'told.log'), 'utf8');
  assert.match(kept, /without them/);
  assert.doesNotMatch(kept, /private words/);
});
