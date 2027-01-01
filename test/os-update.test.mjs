// housesitter restart-copilot --os-updates: macOS installs its own updates; housesitter reads what is pending and what macOS
// will do (no admin rights), and shortly before it acts gets every session to a safe point, arms the Apple Account prompt and
// writes the sessions owed a resume; it stands down if the Mac does not restart. The agent is asked to install it, and to fix
// whatever management says is wrong, as soon as either shows.
import './setup.mjs';
import { commandBarrier } from './paired-launchd-2075.mjs';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { INSTALLING, OS, askText, decide, logSince, parseCompliance, parseDefaults, parseEnforced, parseNative, parseUpdates, pass, queuedTonight, readOs, realOsDeps, renderOs, updateStage } from '../src/os-update.mjs';
import { readState as readRun, resumeOnly, runInProgress } from '../src/copilot-app.mjs';
import { peerWatch } from '../src/peer-watch.mjs';
import { DONE, MID_TURN, makeHome, startApp } from './fake_app.mjs';

const skip = typeof WebSocket !== 'function';
const SCRATCH = process.env.TMPDIR; // the sandbox setup.mjs removes
const BUNDLE = '/Applications/Fake Copilot.app';
const A = 'aaaaaaaa-0000-4000-8000-000000000001', B = 'bbbbbbbb-0000-4000-8000-000000000002', C = 'cccccccc-0000-4000-8000-000000000003';
const LISTING = `Software Update Tool

Finding available software
Software Update found the following new or updated software:
* Label: macOS 27.2.2-26B140
\tTitle: macOS 27.2.2, Version: 27.2.2, Size: 1234567KiB, Recommended: YES, Action: restart,
* Label: Safari27.2-27.2
\tTitle: Safari, Version: 27.2, Size: 100KiB, Recommended: YES,
`;
const UPDATE = { label: 'macOS 27.2.2-26B140', title: 'macOS 27.2.2', version: '27.2.2', restart: true };

for (const [count, logMiB] of [[20, 1], [200, 8]]) test(`larger pending updates ${count} read-only timing stand-in`, async () => {
  const build = performance.now();
  const now = new Date('2026-12-31T12:00:00Z').getTime();
  const listing = Array.from({ length: count }, (_, i) =>
    `* Label: macOS 27.2.2-synthetic-${i}\n\tTitle: macOS 27.2.2, Version: 27.2.2, Size: 1234KiB, Recommended: YES, Action: restart,\n`).join('');
  const line = '2026-12-31 11:00:00+00 synthetic softwareupdated[1]: synthetic pending-update observation\n';
  const log = line.repeat(Math.ceil(logMiB * 1024 * 1024 / line.length)) +
    '2026-12-31 11:00:00+00 synthetic softwareupdated[1]: EnforcedInstallDate:2027-01-03T12:00:00Z|VersionString:27.2.2|\n';
  const forbidden = () => { throw new Error('A read-only stand-in attempted a mutating or live operation'); };
  const reads = [];
  const deps = {
    now: () => now, readState: () => ({}), bootTime: async () => 0,
    listUpdates: async () => { reads.push('listing'); return { ok: true, text: listing }; },
    version: async () => '27.2.1', compliance: async (since) => { assert.equal(since, undefined); return null; },
    native: async () => ({ install: true, download: true }), installLog: () => { reads.push('log'); return log; },
    hour: () => 12, idleMs: async () => 0, imminent: async () => false,
    writeState: forbidden, status: forbidden, lastWrite: forbidden, tell: forbidden, expectReboot: forbidden,
    open: forbidden, kill: forbidden, hk: forbidden, sql: forbidden,
  };
  const built = performance.now();
  const barrierSeconds = commandBarrier();
  const commandStart = Number(process.hrtime.bigint()) / 1e9;
  const result = await pass({ dry_run: true }, deps);
  const commandEnd = Number(process.hrtime.bigint()) / 1e9;
  const ran = performance.now();
  assert.deepEqual(reads, ['listing', 'log']);
  assert.equal(result.decision.code, 'before-deadline');
  assert.equal(result.decision.action, 'hold');
  assert.equal(result.update.label, 'macOS 27.2.2-synthetic-0');
  assert.equal(result.enforced.at, Date.parse('2027-01-03T12:00:00Z'));
  console.log('PROBE_TIMING ' + JSON.stringify({ fixture: `updates-${count}`, updates: count, log_bytes: Buffer.byteLength(log),
    build_seconds: (built - build) / 1000, command_seconds: commandEnd - commandStart,
    command_start: commandStart, command_end: commandEnd,
    barrier_seconds: barrierSeconds,
    assertion_seconds: (performance.now() - ran) / 1000 }));
});

test('parseUpdates reads softwareupdate -l and tells a restart from a plain update', () => {
  const u = parseUpdates(LISTING);
  assert.deepEqual(u.map((x) => [x.label, x.version, x.restart]), [['macOS 27.2.2-26B140', '27.2.2', true], ['Safari27.2-27.2', '27.2', false]]);
  assert.deepEqual(parseUpdates('No new software available.'), []);
});


const LOG_LINE = '2026-11-15 11:41:10.557 Df softwareupdated[73513:8aeb985] [com.apple.SoftwareUpdateMacController:DDM] Sorted valid enforced-su declarations: ( "SUCoreDDMDeclaration (DeclarationKey:com.apple.RemoteManagement.SoftwareUpdateExtension/7341AD9C:MDE0=|EnforcedInstallDate:2026-11-21T00:00:00|VersionString:27.2.2|BuildVersionString:(null)|DetailsURL:(null)|NotificationsEnabled:YES)" )';

const DEFAULTS = `{
    AutomaticDownload = 1;
    AutomaticallyInstallMacOSUpdates = 1;
    CriticalUpdateInstall = 1;
    DDMPersistedErrorKey =     {
    };
    FirstInstallTonightDateDictionary =     {
        "MSU_UPDATE_26B131_patch_27.2.1_minor" = "2026-11-10 15:30:06 +0000";
    };
    InstallDateDictionary =     {
        26B123 = "2026-11-06 17:36:58 +0000";
        26B131 = "2026-11-15 19:54:12 +0000";
    };
    LastResultCode = 2;
}`;

test('parseNative and parseEnforced read what macOS and the management server have set, with no admin rights', () => {
  const n = parseNative({ AutomaticCheckEnabled: 1, AutomaticDownload: 1, AutomaticallyInstallMacOSUpdates: 1, CriticalUpdateInstall: 1, FirstInstallTonightDateDictionary: { 'MSU_UPDATE_26B131_patch_27.2.1_minor': 'x' } });
  assert.deepEqual([n.check, n.download, n.install, n.critical, n.scheduled.length], [true, true, true, true, 1]);
  assert.equal(parseNative({ AutomaticDownload: 1 }).install, false);
  const t = parseNative(parseDefaults(DEFAULTS));
  assert.deepEqual([t.download, t.install, t.critical, t.scheduled, t.installed], [true, true, true, ['MSU_UPDATE_26B131_patch_27.2.1_minor'], ['26B123', '26B131']]);
  const e = parseEnforced(`noise\n${LOG_LINE}\n`);
  assert.equal(e.version, '27.2.2');
  assert.equal(e.at, new Date(2026, 10, 21, 0, 0, 0).getTime(), 'a date without a zone is the Mac\'s local time');
  assert.equal(parseEnforced('nothing here'), null);
  assert.ok(INSTALLING.test('CurrentProgressStateName = SUMacControllerProgressStateApplying'));
  assert.ok(!INSTALLING.test('CurrentProgressStateName = SUMacControllerProgressStatePrepared'));
});

test('decide: at the enforced deadline less the lead, in the quiet hours with nobody there, or when the install starts; never twice for the same trigger', () => {
  const day = new Date(2026, 10, 20, 12, 0, 0).getTime();
  const deadline = new Date(2026, 10, 21, 0, 0, 0).getTime();
  const native = { install: true, download: true };
  const enforced = { at: deadline, version: '27.2.2', date: '2026-11-21T00:00:00' };
  const base = { update: UPDATE, native, enforced: null, state: {}, now: day, hour: 12, idleMs: 0, imminent: false };
  assert.equal(decide({ ...base, update: null }).code, 'nothing-pending');
  assert.equal(decide({ ...base, state: { completed: { label: UPDATE.label, at: 'x' } } }).code, 'done');
  assert.equal(decide({ ...base, enforced }).code, 'before-deadline', 'noon is hours before the lead starts');
  const lead = decide({ ...base, enforced, now: deadline - OS.lead + 60000, hour: 22 });
  assert.deepEqual([lead.action, lead.code, lead.until], ['run', 'deadline', deadline + OS.afterDeadline]);
  assert.equal(decide({ ...base, enforced, now: deadline - OS.lead + 60000, hour: 22, state: { safe: { key: lead.key, at: 'x' } } }).action, 'hold', 'the deadline safe point runs once');
  assert.equal(decide({ ...base, enforced: { ...enforced, version: '27.3' }, now: deadline - 60000, hour: 23 }).code, 'waiting', 'a deadline for another version is not ours');
  const night = { ...base, state: { tonight: true }, now: new Date(2026, 10, 20, 3, 0, 0).getTime(), hour: 3, idleMs: 30 * 60000 };
  assert.equal(decide(night).code, 'night');
  assert.equal(decide({ ...night, state: { tonight: false, stage: 'staged' } }).action, 'hold', 'downloaded, but macOS has not queued it for tonight');
  const late = { ...night, state: { stage: 'staged' }, enforced: { at: night.now - 3 * 3600000, version: '27.2.2', date: 'x' } };
  assert.equal(decide(late).code, 'night', 'past its deadline macOS forces it without queueing it');
  assert.equal(decide({ ...late, state: {} }).action, 'hold', 'past its deadline but not downloaded');
  assert.equal(decide({ ...late, enforced: { ...late.enforced, version: '27.2.1' } }).action, 'hold', 'an old deadline for another version');
  assert.equal(decide({ ...night, idleMs: 60000 }).action, 'hold', 'somebody is at the Mac');
  assert.equal(decide({ ...night, idleMs: null }).action, 'hold');
  assert.equal(decide({ ...night, hour: 5 }).action, 'hold', 'the window ends at 05:00');
  assert.equal(decide({ ...night, state: { tonight: true, safe: { key: decide(night).key, at: 'x' } } }).action, 'hold', 'once a night');
  assert.equal(decide({ ...base, imminent: true }).code, 'imminent');
  assert.equal(decide({ ...base, force: true }).code, 'manual');
  assert.equal(decide({ ...base, native: { install: false } }).action, 'hold');
});

// A deadline as softwareupdated writes it: the Mac's local time, whole seconds.
const local = (ms) => { const d = new Date(Math.ceil(ms / 1000) * 1000); return new Date(d - d.getTimezoneOffset() * 60000).toISOString().slice(0, 19); };

// softwareupdated putting an update on, or taking it off, tonight's installs (the mini's install.log, 2026-11-10 and 2026-11-12).
const tonight = (what, { at = Date.now(), build = '26B140', v = '27.2.2' } = {}) => `${local(at).replace('T', ' ')}-08 Aris-Mac-Mini softwareupdated[587]: SUOSUInstallTonightManager: ${what} SUMacControllerDescriptor(UUID:F9B25468-18F3-5D7C-B399-C74DFA669DA3 SU:macOS ${v} ${build} (Customer)(SU) SFR:macOS ${v} ${build} (Customer) BRAIN:${build} BRIDGEOS:NO((null)) ROSETTA:YES((null)) RECOVERYOS:YES SPLAT:(null))\n`;
const [QUEUED, REMOVED] = ['Queued', 'Removing queued descriptor'];

const worlds = [];
after(async () => { for (const w of worlds) await w.done(); });

async function world({ hour = 12, idle = 3600000, native = { install: true, download: true, critical: true }, enforced = null, imminent = false, version = '27.2.1', compliance = null, now = Date.now } = {}) {
  const home = fs.mkdtempSync(path.join(SCRATCH, 'os-'));
  const root = fs.mkdtempSync(path.join(SCRATCH, 'os-root-'));
  makeHome(home, [{ id: A, title: 'busy a', mode: 'autopilot', running: true, events: MID_TURN }, { id: B, title: 'idle b', events: DONE }, { id: C, title: 'busy c', mode: 'interactive', events: MID_TURN }], now);
  const app = await startApp(home, { now });
  const w = { home, root, app, told: [], armed: [], opens: 0, kills: [], hk: [], procs: [{ pid: 100, ppid: 1, command: `${BUNDLE}/Contents/MacOS/fake` }], startedAt: now() - 600000, listing: LISTING, owedWhileArmed: null, stateWhileArmed: null, loaded: new Set(), boot: null };
  const d = realOsDeps({ home: root, copilotHome: home, state: path.join(root, 'state'), bin: '/b/housesitter.mjs', node: '/n/node' });
  Object.assign(d, {
    now,
    sql: app.sql,
    hackamore: ['hackamore'],
    keepOpen: () => false,
    appDir: () => BUNDLE,
    appExe: async () => 'fake',
    ps: async () => w.procs,
    startedAt: async () => w.startedAt,
    sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 20))),
    hk: async (argv) => {
      w.hk.push(argv.slice(0, 2).join(' '));
      if (argv[0] === 'ls') return { code: 0, json: { actions: [{ name: 'menu', input: { properties: { item: { enum: ['App > Quit Fake'] } } } }] } };
      w.procs = [];
      return { code: 0, json: {} };
    },
    kill: (pid) => { w.kills.push(pid); w.procs = w.procs.filter((p) => p.pid !== pid); return true; },
    open: async () => { w.opens++; return { code: 0, stderr: '' }; },
    tell: async (t) => { w.told.push(t); return { ok: true }; },
    listUpdates: async () => ({ ok: true, text: w.listing }),
    native: async () => native,
    version: async () => version,
    compliance: async () => w.compliance ?? compliance,
    installLog: () => { if (typeof enforced === 'function') enforced = enforced(); return `${enforced ? `${local(Date.now() - 60000).replace('T', ' ')}-08 mini softwareupdated[1]: EnforcedInstallDate:${local(enforced.at)}|VersionString:${enforced.version}|\n` : ''}${w.log || ''}`; },
    imminent: async () => imminent,
    idleMs: async () => idle,
    hour: () => hour,
    expectReboot: (why) => { w.armed.push(why); w.owedWhileArmed = d.owed.get(); w.stateWhileArmed = d.readState(); },
    bootTime: async () => w.boot,
    lastWrite: () => {},
  });
  w.deps = d;
  w.opts = { app: 'Fake Copilot', resume: true, t: { settle: 200, grace: 0, quit: 400, up: 2000, delivery: 3000, retry: 400, tries: 2 }, os: { manualWait: 100 } };
  let closed = false;
  w.done = async () => {
    if (closed) return;
    closed = true;
    await app.close();
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  };
  worlds.push(w);
  return w;
}

test('a Mac that keeps the app open: sessions asked in an app process that has since stopped are not messaged when the update stands down', { skip }, async () => {
  for (const moved of [false, true]) {
    const w = await world({ enforced: () => ({ at: Date.now() + 30, version: '27.2.2', date: '2026-11-21T00:00:00' }) });
    w.deps.keepOpen = () => true;
    let start = 1000;
    w.deps.startedAt = async () => start;
    const arm = w.deps.expectReboot;
    w.deps.expectReboot = (x) => { if (moved) start = 2000; return arm(x); };
    const r = await pass({ ...w.opts, os: { lead: 60000, afterDeadline: 300 } }, w.deps);
    assert.equal(r.decision.code, 'deadline');
    const got = (re) => w.app.received.filter((m) => re.test(m.prompt)).length;
    assert.equal(got(/Heads up.*no message to resume is sent/), 2);
    assert.equal(got(/was called off/), moved ? 0 : 2);
  }
});

test('at the enforced deadline: sessions reach a safe point with the app left running, the prompt is armed and the resume owed; when the Mac does not restart it stands down', { skip }, async () => {
  const w = await world({ enforced: () => ({ at: Date.now() + 30, version: '27.2.2', date: '2026-11-21T00:00:00' }) });
  const r = await pass({ ...w.opts, os: { lead: 60000, afterDeadline: 300 } }, w.deps);
  assert.equal(r.decision.code, 'deadline');
  const asked = w.app.received.filter((m) => /Heads up/.test(m.prompt));
  assert.deepEqual(asked.map((m) => m.id).sort(), [A, C], 'the working sessions are asked to reach a safe point');
  assert.match(asked[0].prompt, /the Mac restarts for a macOS update \(27\.2\.2\) that macOS installs by itself/);
  assert.equal(w.armed.length, 1);
  assert.match(w.armed[0], /macOS update \(27\.2\.2\).*reboot/);
  assert.deepEqual(w.owedWhileArmed.sort(), [A, C], 'the sessions owed a resume are written down before the Mac can restart');
  assert.deepEqual([w.stateWhileArmed.reboot.label, w.stateWhileArmed.reboot.planned], [UPDATE.label, true], 'the reboot is recorded as planned while holding');
  assert.deepEqual([w.hk.includes('do menu'), w.opens, w.kills.length], [false, 0, 0], 'the app is never quit');
  assert.deepEqual(w.app.received.filter((m) => /was called off/.test(m.prompt)).map((m) => m.id).sort(), [A, C], 'nothing happened: the sessions are told to carry on');
  assert.deepEqual(w.deps.owed.get(), [], 'nothing stays owed');
  const st = w.deps.readState();
  assert.equal(st.reboot, null);
  assert.equal(st.safe.outcome, 'stood-down');
  assert.match(w.told.join(), /requires it/, 'the agent was asked to install it first');
  const again = await pass({ ...w.opts, os: { lead: 60000, afterDeadline: 300 } }, w.deps);
  assert.equal(again.decision.action, 'hold', 'once per deadline');
  await w.done();
});

test('the quiet hours with nobody at the Mac, and the install starting, each run the safe point', { skip }, async () => {
  const night = await world({ hour: 3 });
  night.log = tonight(QUEUED);
  assert.equal((await pass({ ...night.opts, os: { minHold: 100, maxHold: 300 } }, night.deps).catch((e) => e)).decision?.code, 'night');
  assert.equal(night.armed.length, 1);
  await night.done();
  const soon = await world({ imminent: true });
  assert.equal((await pass({ ...soon.opts, os: { imminentWithin: 200 } }, soon.deps)).decision.code, 'imminent');
  assert.equal(soon.armed.length, 1);
  await soon.done();
});

test('an overnight hold stays fresh for peer-watch, but a job that stops holding is reported, unless the Mac restarted as planned', { skip }, async () => {
  for (const end of ['held to the end', 'job died', 'Mac restarted', 'another restart']) {
    const dies = end === 'job died' || end === 'Mac restarted';
    let now = Date.now();
    const w = await world({ hour: 3, now: () => now });
    w.log = tonight(QUEUED, { at: now });
    w.deps.sql = async () => [];
    const notices = [];
    let booted = 0;
    const p = { peek: async () => ({ messages: [] }), flush: async () => ({}), send: async (text) => { notices.push(text); } };
    const watch = peerWatch({ p, dir: path.join(w.root, 'peer'), restartDir: w.deps.state, clock: () => now, bootedAt: () => booted, probe: async () => true });
    const status = () => JSON.parse(fs.readFileSync(path.join(w.deps.state, 'status.json'), 'utf8'));
    w.deps.restartState = status;
    const theirs = { state: 'failed', step: 'failed at quit', started: 'another', updated: 'then' };
    let holdingAt;
    w.deps.sleep = async (ms) => {
      if (!w.armed.length) {
        await new Promise((resolve) => setTimeout(resolve, 1));
        return;
      }
      if (status().started !== 'another') assert.match(status().step, /^holding until .* for the Mac to restart$/);
      holdingAt ??= now;
      if (dies && now - holdingAt >= 30 * 60000) throw new Error('job stopped');
      now += ms;
      if (end === 'another restart') { if (now - holdingAt === 30 * 60000) w.deps.status(theirs); return; }
      if ((now - holdingAt) % (5 * 60000) === 0) {
        await watch.tick();
        assert.deepEqual(notices, [], 'a live hold does not trigger a restart notice');
        if (now - holdingAt > 10 * 60000) assert.equal(runInProgress(w.deps.state, now), null, 'the heartbeat still looks after the app');
      }
    };
    const opts = { ...w.opts, os: { minHold: 65 * 60000, maxHold: 65 * 60000 } };
    if (dies) {
      await assert.rejects(pass(opts, w.deps), /job stopped/);
      assert.match(status().step, /^holding until .* for the Mac to restart$/);
      const looks = async (at) => (await resumeOnly({ ...w.opts, t: { up: 0 } }, { ...w.deps, now: () => at, sleep: async () => {}, restartState: status })).skipped;
      assert.notEqual(await looks(now + 60000), 'a restart is running', 'a Mac back within minutes resumes its sessions at once');
      if (end === 'Mac restarted') booted = now + 5 * 60000;
      now += 21 * 60000;
      await watch.tick();
      await watch.tick();
      if (booted) { assert.deepEqual(notices, []); await w.done(); continue; }
      assert.equal(notices.length, 1);
      assert.match(notices[0], /stopped updating at step "holding until .* for the Mac to restart" \(the job may have died\)/);
    } else {
      const result = await pass(opts, w.deps);
      assert.equal(result.decision.code, 'night');
      assert.ok(now - holdingAt >= 65 * 60000);
      assert.deepEqual(notices, []);
      if (end === 'another restart') assert.deepEqual(status(), theirs, 'the record of a restart that began during the hold is left alone');
      else assert.equal(status().state, 'done');
    }
    await w.done();
  }
});

test('outside every trigger, or with a person at the Mac overnight, nothing is touched', { skip }, async () => {
  const day = await world({ hour: 14, enforced: { at: Date.now() + 3 * 86400000, version: '27.2.2', date: 'x' } });
  day.log = tonight(QUEUED);
  assert.equal((await pass(day.opts, day.deps)).decision.code, 'before-deadline');
  assert.deepEqual([day.armed.length, day.app.received.length], [0, 0]);
  await day.done();
  const busy = await world({ hour: 3, idle: 60000 });
  busy.log = tonight(QUEUED);
  assert.equal((await pass(busy.opts, busy.deps)).decision.action, 'hold');
  assert.deepEqual([busy.armed.length, busy.app.received.length], [0, 0]);
  await busy.done();
});

test('--now: the safe point at once, one message to restart the Mac, then it stands down if nobody does', { skip }, async () => {
  const w = await world({ hour: 14, idle: 0 });
  const r = await pass({ ...w.opts, force: true }, w.deps);
  assert.equal(r.decision.code, 'manual');
  assert.equal(w.armed.length, 1);
  assert.equal(w.told.length, 1);
  assert.match(w.told[0], /^Ready for the restart: every working session is at a safe point\. Install macOS 27\.2\.2 now: press Restart Now \(or Update Now\) in System Settings/);
  assert.equal(w.opens, 0);
  assert.equal(w.app.received.filter((m) => /was called off/.test(m.prompt)).length, 2);
  await w.done();
});

const restarted = async ({ app = 15, keepOpen = true } = {}) => {
  const w = await world();
  w.listing = 'No new software available.';
  w.deps.writeState({ reboot: { at: iso(-40), label: 'macOS 27.2.2-26B140', planned: true }, checked_at: iso(0) });
  w.deps.status({ state: 'running', step: 'settle ended', started: iso(-50), updated: iso(-40) });
  w.deps.owed.set([A, B], 'the reboot');
  w.deps.keepOpen = () => keepOpen;
  w.boot = Date.now() - 20 * 60000;
  w.startedAt = Date.now() - app * 60000;
  return w;
};
const iso = (min) => new Date(Date.now() + min * 60000).toISOString();

test('after a planned restart the status says so, and where the app reopens its own sessions the agent is told once which ones did nothing since', { skip }, async () => {
  const w = await restarted();
  w.deps.history = (id) => ({ mtime: 0, lines: [JSON.stringify({ type: 'assistant.turn_start', timestamp: iso(id === B ? 0 : -45), data: {} })] });
  await pass(w.opts, w.deps);
  assert.equal(w.deps.readState().completed.label, 'macOS 27.2.2-26B140');
  const s = readRun(w.deps.state);
  assert.deepEqual([s.state, s.stale, s.step], ['done', false, 'the Mac restarted for macOS 27.2.2-26B140'], 'not a job that may have died');
  assert.equal(w.told.length, 1);
  assert.match(w.told[0], new RegExp(`^This session was working before .*: ${A}\\..*--resume-only --also ${A}$`));
  await pass(w.opts, w.deps);
  assert.equal(w.told.length, 1, 'once');
  await w.done();
});

test('sessions are not called left behind while the app is still opening them, or where the resume watcher sends them', { skip }, async () => {
  for (const o of [{ app: 3 }, { keepOpen: false }]) {
    const w = await restarted(o);
    await pass(w.opts, w.deps);
    assert.deepEqual(w.told, []);
    assert.deepEqual(w.deps.owed.get(), [A, B], 'still owed');
    await w.done();
  }
});

test('two successive nights: each stand-down keeps that night\'s safe-point time, never the previous night\'s', { skip }, async () => {
  let clock = new Date(2026, 11, 15, 3, 0, 0).getTime();
  const w = await world({ hour: 3, now: () => clock });
  w.deps.sleep = async (ms) => { clock += ms; };
  let reads = 0;
  w.deps.sql = (query) => { reads++; return w.app.sql(query); };
  const opts = { ...w.opts, os: { minHold: 100, maxHold: 300 } };
  w.log = tonight(QUEUED, { at: clock - 3600000 });
  await pass(opts, w.deps);
  const first = w.deps.readState().safe;
  assert.equal(first.outcome, 'stood-down');
  assert.equal(Date.parse(first.at), new Date(2026, 11, 15, 3, 0, 5).getTime(), 'quiet sessions reached the safe point at the first five-second check');
  clock = new Date(2026, 11, 16, 3, 0, 0).getTime();
  await pass(opts, w.deps);
  const second = w.deps.readState().safe;
  assert.match(second.key, /:2026-12-16$/);
  assert.equal(second.outcome, 'stood-down');
  assert.equal(Date.parse(second.at), new Date(2026, 11, 16, 3, 0, 5).getTime(), 'the second night carries its own safe-point time');
  assert.notEqual(second.at, first.at);
  // Per night: two initial snapshots, one quiet check, and four sends (ask and cancel for each busy session).
  assert.ok(reads <= 2 * (2 + 1 + 4), `${reads} database reads over two nights`);
  await w.done();
});

const ID = 'MSU_UPDATE_26B140_patch_27.2.2_minor';
const DOWNLOADING = `softwareupdated[1]: BackgroundActivity: Selected product to download: <SUOSUProduct: ${ID}>`;
const STAGED = `${DOWNLOADING}\nsoftwareupdated[1]: SUOSULoginCredentialPolicyManager: AutoUpdate enabled for ${ID}`;

test('updateStage counts only entries that name this build', () => {
  assert.equal(updateStage('', UPDATE), null);
  const other = STAGED.replaceAll('26B140', '26B131');
  assert.equal(updateStage(`new updates: [${ID}]\n${other}\nDownload finished: (null)\nSUOSUPostLogoutInstallOperation: x`, UPDATE), null);
  assert.equal(updateStage(DOWNLOADING, UPDATE), 'downloading');
  assert.equal(updateStage(STAGED, UPDATE), 'staged');
});

// The mini, the night of 2026-12-22 to 23: 27.3.1 was downloaded, macOS never queued it, and 7 sessions stopped until 05:00 for nothing.
const MINI = `2026-12-21 23:25:31-08 Aris-Mac-Mini softwareupdated[625]: SUOSUMobileSoftwareUpdateController: Download finished: (null)
2026-12-21 23:25:31-08 Aris-Mac-Mini softwareupdated[625]: SUOSULoginCredentialPolicyManager: AutoUpdate enabled for MSU_UPDATE_26C91_patch_27.3.1_minor
2026-12-21 23:25:31-08 Aris-Mac-Mini softwareupdated[625]: SUOSULoginCredentialPolicyManager: MSU will auto install
2026-12-23 01:45:03-08 Aris-Mac-Mini softwareupdated[99410]: SUOSULoginCredentialPolicyManager: AutoUpdate enabled for MSU_UPDATE_26C91_patch_27.3.1_minor
`;

test('a downloaded update that macOS has not queued for tonight pauses nobody; once it is queued, the night safe point runs', { skip }, async () => {
  let clock = new Date(2026, 11, 23, 2, 0, 14).getTime();
  const w = await world({ hour: 3, now: () => clock });
  w.listing = '* Label: macOS 27.3.1-26C91\n\tTitle: macOS 27.3.1, Version: 27.3.1, Size: 1KiB, Recommended: YES, Action: restart,\n';
  w.deps.sleep = async (ms) => { clock += ms; };
  w.log = MINI;
  const opts = { ...w.opts, os: { minHold: 100, maxHold: 300 } };
  const r = await pass(opts, w.deps);
  assert.deepEqual([r.decision.action, w.app.received.length, w.armed.length], ['hold', 0, 0]);
  assert.equal(w.deps.readState().stage, 'staged', 'it really is downloaded');
  w.log = MINI + tonight(QUEUED, { at: clock, build: '26C91', v: '27.3.1' });
  assert.equal((await pass(opts, w.deps)).decision.code, 'night');
  assert.equal(w.armed.length, 1);
  await w.done();
});

test('queuedTonight: the last entry that names this build decides, and a rotated log keeps the last look', { skip }, async () => {
  assert.equal(queuedTonight(MINI, UPDATE), null);
  assert.equal(queuedTonight(tonight(QUEUED, { build: '26B131' }), UPDATE), null, 'another build');
  assert.equal(queuedTonight(tonight(QUEUED), UPDATE), true);
  assert.equal(queuedTonight(tonight(QUEUED) + tonight(REMOVED), UPDATE), false);
  assert.equal(queuedTonight(tonight(QUEUED) + tonight(REMOVED) + tonight(QUEUED), UPDATE), true);
  const w = await world({ hour: 14 });
  const look = async (log) => { w.log = log; await pass(w.opts, w.deps); return w.deps.readState().tonight; };
  assert.equal(await look(tonight(QUEUED)), true);
  assert.equal(await look(''), true, 'just rotated');
  assert.equal(await look(tonight(QUEUED, { at: Date.now() - 3 * 86400000 })), false, 'the entry is too old to still count');
  await w.done();
});

test('each log line carries the time it was written, not the time the pass began', { skip }, async () => {
  const began = new Date(2026, 11, 23, 2, 0, 14).getTime();
  let clock = began;
  const w = await world({ hour: 3, now: () => clock });
  w.deps.sleep = async (ms) => { clock += ms; };
  w.log = tonight(QUEUED, { at: began });
  const lines = [];
  await pass({ ...w.opts, os: { minHold: 3600000, maxHold: 3600000, relook: 3600000 } }, w.deps, (m) => lines.push(m));
  const last = lines.find((l) => /did not restart/.test(l));
  assert.ok(Date.parse(last.split(' ')[0]) >= began + 3600000 - 1000, last);
  await w.done();
});

test('logSince: only entries of the last while, and whether the log goes back that far', () => {
  const now = new Date(2026, 11, 21, 12, 0, 0).getTime();
  const log = '2026-12-10 09:00:00-08 mini a\n\tmore\n2026-12-21 11:30:00-08 mini b\n\tmore';
  assert.deepEqual(logSince(log, now, 3600000), { text: '2026-12-21 11:30:00-08 mini b\n\tmore', whole: true });
  assert.equal(logSince(log.split('\n').slice(2).join('\n'), now, 3600000).whole, false, 'just rotated');
  assert.deepEqual(logSince(log, now + 86400000, 3600000), { text: '', whole: true });
});

test('the agent is asked at once, again after a day while it is still there, and again if asking failed', { skip }, async () => {
  const w = await world({ hour: 14, native: { install: false } });
  let clock = Math.floor(Date.now() / 1000) * 1000; // the state keeps whole seconds, so this makes the day end to the millisecond
  w.deps.now = () => clock;
  const tell = w.deps.tell;
  w.deps.tell = async () => ({ ok: false });
  await pass(w.opts, w.deps);
  w.deps.tell = tell;
  await pass(w.opts, w.deps); await pass(w.opts, w.deps);
  assert.equal(w.told.length, 1);
  assert.match(w.told[0], /^macOS 27\.2\.2 is waiting\. Install it now.*\n1\. Run: housesitter restart-copilot --os-updates --now --why/);
  w.log = STAGED;
  await pass(w.opts, w.deps);
  assert.equal(w.told.length, 1, 'how far the download has got is not news');
  assert.match(renderOs(readOs(path.join(w.root, 'state'))), /macOS 27\.2\.2-26B140 is DOWNLOADED and ready to install; no enforced date; overnight installs are off/);
  clock += OS.reask;
  await pass(w.opts, w.deps);
  assert.equal(w.told.length, 2);
  await w.done();
});

test('a planned restart that is over, or whose --now was killed, does not silence the next ask', { skip }, async () => {
  const ago = (ms) => new Date(Date.now() - ms).toISOString();
  for (const [reboot, verified, asks] of [[ago(2 * 86400000), { at: ago(2 * 86400000) }, 1], [ago(5 * 86400000), null, 1], [ago(60000), null, 0]]) {
    const w = await world({ hour: 14 });
    w.deps.writeState({ reboot: { at: reboot, label: 'macOS 27.2-26B100', planned: true }, verified, completed: { label: 'macOS 27.2-26B100', at: reboot } });
    await pass(w.opts, w.deps);
    assert.equal(w.told.length, asks);
    await w.done();
  }
});

test('--now: the restart window starts when the sessions settle, however long that took', { skip }, async () => {
  let clock = Date.now();
  const w = await world({ hour: 14, now: () => clock });
  w.deps.sleep = async (ms) => { clock += ms; };
  let ready;
  w.deps.tell = async () => { ready = clock += 35 * 60000; return { ok: true }; }; // the clock has passed the window counted from the start
  await pass({ ...w.opts, force: true, os: {} }, w.deps);
  assert.ok(clock - ready >= OS.manualWait, `held ${clock - ready} ms after Ready`);
  await w.done();
});

test('a day without an answer from Company Portal is asked about once a day, and an answer ends it', { skip }, async () => {
  const w = await world({ hour: 14 });
  w.listing = 'No new software available.';
  let clock = Date.now();
  const from = clock;
  let answer = null;
  w.deps.now = () => clock;
  w.deps.compliance = async () => answer;
  const hours = async (n) => { for (let i = 0; i < n; i++) { clock += 3600000; await pass(w.opts, w.deps); } };
  await hours(24);
  assert.equal(w.told.length, 0);
  await hours(1);
  assert.equal(w.told.length, 1);
  assert.ok(w.told[0].includes(`Company Portal has given no answer since ${new Date(from + 3600000).toISOString().slice(0, 19)}Z`), w.told[0]);
  await hours(23);
  assert.equal(w.told.length, 1);
  await hours(1);
  assert.equal(w.told.length, 2);
  answer = { at: clock + 3600000, ok: true, items: [] };
  await hours(1);
  assert.equal(w.deps.readState().unread_since, null);
  answer = null;
  await hours(24);
  assert.equal(w.told.length, 2);
  await w.done();
});

test('Company Portal is started once for each answer wanted, an old answer is unknown, and one that comes and goes is not news', { skip }, async () => {
  const w = await world({ hour: 14 });
  w.listing = 'No new software available.';
  let clock = Date.now();
  const starts = [];
  let answer = { at: clock - 86400000, ok: false, items: ['a: x'] };
  w.deps.now = () => clock;
  w.deps.compliance = async (since) => { if (since) starts.push(clock); return answer; };
  const next = async (a) => { answer = a; clock += OS.recheck; await pass(w.opts, w.deps); };
  await next(answer); await next(answer);
  assert.deepEqual([starts.length, w.told.length, w.deps.readState().compliance], [1, 0, null]);
  assert.match(renderOs(readOs(path.join(w.root, 'state'), clock)), /management: unknown; Company Portal gave no new answer/);
  await next({ at: clock, ok: false, items: ['a: x'] }); await next(null); await next({ at: clock, ok: false, items: ['a: x'] });
  assert.equal(w.told.length, 1);
  await next({ at: clock, ok: false, items: ['a: x', 'b: y'] });
  assert.equal(w.told.length, 2, 'a new item is');
  await w.done();
});

test('a new major macOS is left to a person until management requires it, and the update beside it comes first', { skip }, async () => {
  const major = { label: 'macOS 28.0-27A1', title: 'macOS 28.0', version: '28.0' };
  assert.equal(askText({ update: major, version: '27.3' }), null);
  assert.match(askText({ update: major, version: '27.3', enforced: { version: '28.0', date: '2027-01-01T00:00:00' } }), /requires it/);
  const w = await world({ hour: 14 });
  w.listing = `* Label: macOS 28.0-27A1\n\tTitle: macOS 28.0, Version: 28.0, Size: 1KiB, Recommended: YES, Action: restart,\n${LISTING}`;
  assert.equal((await pass(w.opts, w.deps)).update.version, '27.2.2');
  await w.done();
});

// A real run of 2026-12-21 to 23, with names and one item replaced. The agent was told seven times to arrange for a person to install
// 27.3.1, and to "take no action"; the Mac was non-compliant on the 23rd, before the deadline of the 26th.
const PORTAL = fs.readFileSync(new URL('./fixtures/company-portal-2026-12-23.log', import.meta.url), 'utf8');

test('parseCompliance picks this Mac out of every device in the log, with each failing item in management\'s words', () => {
  assert.deepEqual(parseCompliance(PORTAL, 'MINI000001'), { at: Date.parse('2026-12-23T15:51:23Z'), ok: false, items: [
    'Update your operating system: You need to update your operating system to 27.3.1 or later.',
    'Example setting is off: Contact your help desk.',
  ] });
  assert.equal(parseCompliance(PORTAL, 'OTHER00001').ok, true);
  assert.equal(parseCompliance(PORTAL, 'NOT-HERE'), null);
  assert.equal(parseCompliance(PORTAL, undefined), null);
  assert.equal(parseCompliance(PORTAL.replace('ComplianceStateDTO.notCompliant', 'ComplianceStateDTO.unknown'), 'MINI000001'), null, 'an unknown state is not a failure');
  const bare = PORTAL.replace('description: Optional("You need to update your operating system to 27.3.1 or later.")', 'description: nil');
  assert.deepEqual(parseCompliance(bare, 'MINI000001').items, ['Update your operating system', 'Example setting is off: Contact your help desk.'], 'an item never takes the next one\'s words');
});

test('the mini, 2026-12-21: the agent is asked to install 27.3.1 the hour it was offered, and hears every failing item on the 23rd', { skip }, async () => {
  const w = await world({ version: '27.3' });
  w.listing = '* Label: macOS 27.3.1-26C91\n\tTitle: macOS 27.3.1, Version: 27.3.1, Size: 3023594KiB, Recommended: YES, Action: restart, \n';
  let clock = Date.parse('2026-12-21T23:00:45Z'); // the update job's own first sight of it
  w.deps.now = () => clock;
  await pass(w.opts, w.deps);
  assert.equal(w.told.length, 1);
  assert.match(w.told[0], /macOS 27\.3\.1 is waiting\. Install it now/);
  assert.ok(!/take no action|that person installs/.test(w.told[0]));
  clock = Date.parse('2026-12-23T15:52:00Z');
  w.compliance = parseCompliance(PORTAL, 'MINI000001');
  await pass(w.opts, w.deps);
  assert.equal(w.told.length, 2);
  assert.match(w.told[1], /not compliant.*\n- Update your operating system.*\n- Example setting is off/);
  assert.match(renderOs(readOs(path.join(w.root, 'state'), clock)), /management: NOT COMPLIANT: Update your operating system/);
  // Installed and restarted: the old answer is no longer evidence, and one item the update did not fix is asked about by itself.
  w.listing = 'No new software available.';
  w.boot = clock + 600000; clock += 1200000;
  await pass(w.opts, w.deps);
  assert.deepEqual([w.told.length, w.deps.readState().compliance], [2, null]);
  w.compliance = { at: clock, ok: false, items: ['Example setting is off: Contact your help desk.'] };
  clock += OS.recheck;
  await pass(w.opts, w.deps);
  assert.match(w.told[2], /- Example setting is off: Contact your help desk\.\n\nPut each item right, then/);
  await w.done();
});

test('a deadline softwareupdated stopped writing is dropped, and a restart asks again what is waiting', { skip }, async () => {
  const w = await world({ hour: 14 });
  const day = (ms) => local(Date.now() + ms).replace('T', ' ');
  w.log = `${day(-11 * 86400000)}-08 mini EnforcedInstallDate:${local(Date.now() + 3600000)}|VersionString:27.2.2|\n${day(-60000)}-08 mini softwareupdated[1]: scan`;
  const r = await pass(w.opts, w.deps);
  assert.deepEqual([r.enforced, r.decision.code], [null, 'waiting']);
  w.deps.writeState({ ...w.deps.readState(), completed: { label: UPDATE.label, at: 'x' }, checked_at: null });
  assert.equal((await pass(w.opts, w.deps)).decision.code, 'waiting', 'a restart that did not install it leaves it waiting');
  w.listing = 'No new software available.'; w.boot = Date.now() + 1000;
  assert.equal((await pass(w.opts, w.deps)).decision.code, 'nothing-pending');
  await w.done();
});
