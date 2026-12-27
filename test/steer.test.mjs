// housesitter steer: another computer can see and drive this Mac's sessions only while the Hub daemon is connected, tracks
// every session and is owned by launchd. A bad state is repaired on its second sighting and told once if it does not hold.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gather, judge, parseHubStatus, parseLaunchd, pass, readable, renderFacts } from '../src/steer.mjs';

const HUB_OK = `WARN GH_TOKEN is set but will be ignored.
hub daemon (PID 3758)
  Connection:      connected
  Server:          https://example.invalid/
  Auto-shutdown:   disabled
  Tracking:        all sessions (track-all)
`;
const LAUNCHD_OK = '\tstate = running\n\tpid = 3758\n';

test('the daemon status and the launchd job are read', () => {
  assert.deepEqual(parseHubStatus(HUB_OK), { running: true, pid: 3758, connection: 'connected', autoShutdown: 'disabled', tracking: 'all sessions (track-all)' });
  assert.equal(parseHubStatus('hub daemon is not running').running, false);
  assert.deepEqual(parseLaunchd(LAUNCHD_OK), { loaded: true, running: true, pid: 3758 });
  assert.deepEqual(parseLaunchd('Could not find service'), { loaded: false, running: false, pid: null });
});

const facts = (over = {}) => ({ agency: '/x/agency', hub: parseHubStatus(HUB_OK), launchd: parseLaunchd(LAUNCHD_OK), device: { name: 'Mini', online: true, activeSessionCount: 120 }, ...over });

test('judge names each way the route can be broken, and what a repair can fix', () => {
  assert.deepEqual(judge(facts()), []);
  assert.deepEqual(judge(facts({ hub: { ...facts().hub, tracking: 'sessions started with --hub' } })).map((b) => b.code), ['not-track-all']);
  assert.deepEqual(judge(facts({ hub: { ...facts().hub, connection: 'reconnecting' } })).map((b) => b.code), ['hub-disconnected']);
  assert.deepEqual(judge(facts({ launchd: { loaded: true, running: true, pid: 99 } })).map((b) => b.code), ['daemon-unsupervised']);
  assert.deepEqual(judge(facts({ hub: { running: false } })).map((b) => b.code), ['hub-down']);
  assert.equal(judge(facts({ deviceError: 'no az' })).every((b) => b.soft), true, 'an unreadable service is not a reason to restart the daemon');
  assert.deepEqual(judge({ agency: null }).map((b) => b.code), ['no-agency']);
});

function rig({ hubText = HUB_OK, launchd = LAUNCHD_OK } = {}) {
  let now = Date.parse('2026-11-16T10:00:00Z');
  const calls = [], told = [];
  const r = {
    calls, told, hubText, launchd,
    deps: {
      agency: '/x/agency', now: () => now, uid: 501,
      ageMs: async () => 3600000,
      agencyRun: async (argv) => {
        calls.push(argv.join(' '));
        if (argv.join(' ') === 'hub status') return { code: 0, stdout: r.hubText, stderr: '' };
        if (argv.join(' ') === 'hub stop') return { code: 0, stdout: '', stderr: '' };
        if (argv.join(' ') === 'hub autostart enable --track-all') { r.hubText = HUB_OK; r.launchd = LAUNCHD_OK; return { code: 0, stdout: '', stderr: '' }; }
        if (argv[1] === 'list-local-sessions') return { code: 0, stdout: JSON.stringify({ sessions: [{ session_id: 'aaaaaaaa-1', source: 'copilot_app' }, { session_id: 'bbbbbbbb-2', source: 'copilot_app' }, { session_id: 'cccccccc-3', source: 'copilot_cli' }] }), stderr: '' };
        throw new Error(`unexpected ${argv}`);
      },
      launchctl: async () => ({ code: 0, stdout: r.launchd, stderr: '' }),
      hubGet: async (p) => {
        if (p === '/devices') return { status: 200, body: [{ deviceName: 'Mini', source: 'DevMachine', platform: 'macos', deviceId: 'd1', online: true, activeSessionCount: 120 }, { deviceName: 'Mac', deviceId: 'd2', online: true, activeSessionCount: 3 }] };
        if (p === '/sessions/aaaaaaaa-1') return { status: 200, body: { title: 'A', status: 'Active', statusDetail: 'Waiting for input' } };
        return { status: 404, body: null };
      },
      sql: async (q) => (q.includes('app_state') ? [{ value: '{"state":{"defaultRemoteSessionMode":"on"}}' }] : [{ m: 'on', n: 5 }, { m: 'export', n: 2 }]),
      readState: () => r.st || {}, writeState: (o) => { r.st = o; },
      tell: async (t) => { told.push(t); return { ok: true }; },
    },
    advance: (ms) => { now += ms; },
    tick: (ms = 60000, o = {}) => { r.advance(ms); return pass(o, r.deps); },
  };
  return r;
}

test('gather reads Hub, launchd, the device, the app default and which live sessions Hub can read', async () => {
  const r = rig();
  const f = await gather(r.deps, { peer: 'Mac' });
  assert.equal(f.device.activeSessionCount, 120);
  assert.deepEqual(f.remote, { default: 'on', on: 5, export: 2, off: 0 });
  assert.deepEqual(f.peer, { name: 'Mac', online: true, activeSessionCount: 3, lastSeenAt: undefined });
  assert.equal(f.sessions.checked, 2, 'only app sessions are counted');
  assert.equal(f.sessions.visible, 1);
  assert.deepEqual(f.sessions.missing, ['bbbbbbbb-2']);
  assert.match(renderFacts(f, []), /another computer can see and drive/);
  assert.equal((await readable(r.deps)).rows[0].detail, 'Waiting for input');
});

test('a healthy pass changes nothing and says nothing', async () => {
  const r = rig();
  const out = await r.tick(60000, { repair: true, sessions: false });
  assert.equal(out.bad.length, 0);
  assert.equal(r.calls.includes('hub stop'), false);
  assert.deepEqual(r.told, []);
});

test('a bad daemon is repaired on its second sighting with the supported pair of commands, not before', async () => {
  const r = rig({ hubText: HUB_OK.replace('all sessions (track-all)', 'sessions started with --hub') });
  await r.tick(60000, { repair: true, sessions: false });
  assert.equal(r.calls.includes('hub stop'), false, 'a restart in flight can look bad for a moment');
  const out = await r.tick(60000, { repair: true, sessions: false });
  assert.deepEqual(r.calls.filter((c) => /^hub (stop|autostart)/.test(c)), ['hub stop', 'hub autostart enable --track-all']);
  assert.equal(out.bad.length, 0);
  assert.deepEqual(r.told, []);
  assert.equal(r.st.bad_runs, undefined);
});

const repair = { repair: true, sessions: false };
const minute = 60000;
const stops = (r) => r.calls.filter((c) => c === 'hub stop').length;

test('a daemon that takes two minutes to be ready and a third to connect gets one repair', async () => {
  const r = rig({ hubText: 'hub daemon is not running', launchd: 'Could not find service' });
  const run = r.deps.agencyRun;
  let started;
  r.deps.ageMs = async () => r.deps.now() - started;
  r.deps.agencyRun = async (args) => {
    if (args[1] === 'autostart') started = r.deps.now();
    if (args[1] === 'status' && started) {
      const age = await r.deps.ageMs();
      r.hubText = age < 2 * minute ? 'hub daemon is not running' : age < 3 * minute ? HUB_OK.replace('connected', 'connecting') : HUB_OK;
    }
    return run(args);
  };
  await r.tick(0, repair);
  const initial = await r.tick(2 * minute, repair);
  const ready = await r.tick(2 * minute, repair);
  const connected = await r.tick(minute, repair);
  assert.equal(stops(r), 1);
  assert.deepEqual(initial.bad.map((b) => b.code), ['hub-starting']);
  assert.equal(ready.facts.hub.connection, 'connecting');
  assert.equal(ready.repaired.length, 0);
  assert.deepEqual(connected.bad, []);
  assert.equal(r.st.bad_since, undefined);
  assert.deepEqual(r.told, []);
});

test('a launchd startup outside steer is protected even from the immediate post-restart check', async () => {
  const r = rig({ hubText: 'hub daemon is not running' });
  const started = r.deps.now();
  r.deps.ageMs = async (pid) => { assert.equal(pid, 3758); return r.deps.now() - started; };
  const out = await r.tick(minute, { ...repair, immediate: true });
  assert.match(renderFacts(out.facts, out.bad), /hub-starting/);
  assert.doesNotMatch(renderFacts(out.facts, out.bad), /not running|hub-down/);
  await r.tick(9 * minute - 1, repair);
  assert.equal(stops(r), 0);
  await r.tick(1, repair);
  assert.equal(stops(r), 1, 'a process that never becomes ready eventually gets a repair');
});

test('an unknown start time protects each new launchd PID without resetting the outage clock', async () => {
  const r = rig({ hubText: 'hub daemon is not running' });
  r.deps.ageMs = async () => null;
  await r.tick(0, repair);
  r.launchd = LAUNCHD_OK.replace('3758', '3759');
  await r.tick(8 * minute, repair);
  await r.tick(2 * minute, repair);
  assert.equal(stops(r), 0);
  assert.equal(r.told.length, 1);
  await r.tick(8 * minute, repair);
  assert.equal(stops(r), 1);
});

test('a launchctl timeout does not cancel the startup window of the previous sighting', async () => {
  const r = rig({ hubText: 'hub daemon is not running' });
  r.deps.ageMs = async () => minute;
  await r.tick(0, repair);
  r.hubText = HUB_OK.replace('connected', 'connecting');
  r.deps.launchctl = async () => ({ code: 1, timedOut: true, stdout: '' });
  const out = await r.tick(minute, repair);
  assert.equal(stops(r), 0);
  assert.deepEqual(out.bad.map((b) => b.code), ['hub-starting', 'hub-disconnected', 'launchd-unread']);
});

test('a long session listing cannot age a connecting observation into a stop', async () => {
  const r = rig({ hubText: HUB_OK.replace('connected', 'connecting') });
  const started = r.deps.now();
  const get = r.deps.hubGet;
  r.deps.ageMs = async () => r.deps.now() - started;
  r.deps.hubGet = async (p) => {
    if (p.startsWith('/sessions/')) {
      r.advance(6 * minute);
      r.hubText = HUB_OK;
    }
    return get(p);
  };
  await r.tick(0, repair);
  const out = await r.tick(2 * minute, { repair: true });
  assert.equal(out.facts.sessions.checked, 2);
  assert.equal(stops(r), 0);
  assert.deepEqual((await r.tick(0, repair)).bad, []);
});

test('upgrading with a recent failed repair and a high bad_runs does not repeat it', async () => {
  const r = rig({ hubText: 'hub daemon is not running', launchd: 'Could not find service' });
  r.st = { bad_since: '2026-11-16T09:50:00Z', bad_runs: 6, last_repair: { at: '2026-11-16T09:58:00Z', ok: false } };
  const out = await r.tick(0, repair);
  assert.equal(stops(r), 0);
  assert.equal(out.facts.repairAfter, '2026-11-16T10:08:00Z');
  assert.match(r.told[0], /1 repair\b/);
  await r.tick(8 * minute, repair);
  assert.equal(stops(r), 1);
});

test('an unreadable status is not death or the first strike against a running Hub', async () => {
  const r = rig();
  const run = r.deps.agencyRun;
  for (const [ms, status] of [
    [0, { code: 1, timedOut: true, stdout: 'hub daemon (PID 3758)' }],
    [2 * minute, { code: 1, stdout: '' }],
    [8 * minute, { code: 0, stdout: 'hub daemon (PID 3758)' }],
  ]) {
    r.deps.agencyRun = async (args) => args[1] === 'status' ? status : run(args);
    const out = await r.tick(ms, { ...repair, immediate: true });
    assert.deepEqual(out.bad.map((b) => b.code), ['hub-status-unread']);
    assert.doesNotMatch(renderFacts(out.facts, out.bad), /not running/);
  }
  assert.equal(r.told.length, 1);
  assert.match(r.told[0], /0 repair/);
  r.deps.agencyRun = run;
  r.hubText = HUB_OK.replace('connected', 'disconnected');
  await r.tick(minute, repair);
  assert.equal(stops(r), 0);
  await r.tick(minute, repair);
  assert.equal(stops(r), 1);
  assert.equal(r.told.length, 2);
});

test('a timed-out status does not hide independent evidence that an old process is offline', async () => {
  const r = rig();
  const run = r.deps.agencyRun;
  r.deps.agencyRun = async (args) => args[1] === 'status' ? { code: 1, timedOut: true, stdout: '' } : run(args);
  r.deps.hubGet = async () => ({ status: 200, body: [{ source: 'DevMachine', platform: 'macos', online: false }] });
  await r.tick(0, repair);
  await r.tick(2 * minute, repair);
  await r.tick(2 * minute, repair);
  assert.equal(stops(r), 1);
});

test('losing the service read does not announce recovery from a known offline device', async () => {
  const r = rig();
  const get = r.deps.hubGet;
  r.deps.hubGet = async () => ({ status: 200, body: [{ source: 'DevMachine', platform: 'macos', online: false }] });
  await r.tick(0, repair);
  await r.tick(2 * minute, repair);
  await r.tick(8 * minute, repair);
  r.deps.hubGet = async () => ({ status: 503 });
  const out = await r.tick(2 * minute, repair);
  assert.deepEqual(out.bad.map((b) => b.code), ['service-unread']);
  assert.equal(stops(r), 1);
  assert.equal(r.told.length, 1);
  r.deps.hubGet = get;
  await r.tick(2 * minute, repair);
  assert.match(r.told[1], /reachable again/);
});

test('overlapping checks cannot both stop Hub, even after a crashed check left a lock', async () => {
  const r = rig({ hubText: 'hub daemon is not running', launchd: 'Could not find service' });
  r.deps.state = fs.mkdtempSync(path.join(os.tmpdir(), 'steer-'));
  const lock = path.join(r.deps.state, 'steer.lock');
  fs.mkdirSync(lock);
  fs.utimesSync(lock, 1, 1);
  const run = r.deps.agencyRun;
  r.deps.agencyRun = async (args) => {
    if (args[1] === 'autostart') {
      r.deps.agencyRun = run;
      const other = await r.tick(minute, { ...repair, immediate: true });
      assert.deepEqual(other.repaired, []);
      assert.equal(other.bad[0].code, 'steer-busy');
    }
    return run(args);
  };
  await r.tick(0, { ...repair, immediate: true });
  assert.equal(stops(r), 1);
  assert.deepEqual((await r.tick(0, repair)).bad, []);
});

test('a failed repair backs off from the end of enable, caps retries and warns during the wait', async () => {
  const r = rig({ hubText: 'hub daemon is not running', launchd: 'Could not find service' });
  const run = r.deps.agencyRun;
  r.deps.agencyRun = async (args) => {
    if (args[1] !== 'autostart') return run(args);
    r.advance(minute);
    return { code: 1, stdout: '', stderr: 'failed' };
  };
  await r.tick(0, repair);
  await r.tick(2 * minute, repair);
  for (const [i, delay] of [10, 20, 40, 60, 60].entries()) {
    await r.tick(delay * minute - 1, { ...repair, immediate: true });
    assert.equal(stops(r), i + 1);
    assert.equal(r.told.length, 1);
    assert.match(r.told[0], /1 repair\b/);
    await r.tick(1, repair);
    assert.equal(stops(r), i + 2);
  }
  r.hubText = HUB_OK;
  r.launchd = LAUNCHD_OK;
  await r.tick(minute, repair);
  await r.tick(9 * minute, repair);
  assert.equal(r.told.length, 2);
  assert.match(r.told[1], /reachable again/);
  r.hubText = HUB_OK.replace('connected', 'disconnected');
  await r.tick(minute, repair);
  await r.tick(minute, repair);
  assert.equal(stops(r), 7, 'a new outage does not inherit the previous backoff');
});

test('a repair that does not hold is told once after ten minutes, and the recovery once', async () => {
  const r = rig({ hubText: HUB_OK.replace('connected', 'disconnected') });
  r.deps.agencyRun = ((orig) => async (argv) => (argv.join(' ') === 'hub autostart enable --track-all' ? { code: 1, stdout: '', stderr: 'no' } : orig(argv)))(r.deps.agencyRun);
  await r.tick(60000, { repair: true, sessions: false });
  await r.tick(60000, { repair: true, sessions: false });
  assert.equal(r.told.length, 0);
  await r.tick(660000, { repair: true, sessions: false });
  assert.equal(r.told.length, 1);
  assert.match(r.told[0], /cannot reliably see and drive/);
  await r.tick(60000, { repair: true, sessions: false });
  assert.equal(r.told.length, 1);
  r.hubText = HUB_OK;
  await r.tick(60000, { repair: true, sessions: false });
  assert.equal(r.told.length, 2);
  assert.match(r.told[1], /reachable again/);
});

test('without --repair nothing is ever changed', async () => {
  const r = rig({ hubText: 'hub daemon is not running' });
  r.launchd = 'Could not find service';
  await r.tick(60000, { sessions: false });
  await r.tick(60000, { sessions: false });
  assert.equal(r.calls.some((c) => /^hub (stop|autostart)/.test(c)), false);
});
