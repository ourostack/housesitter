import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { deps as shepherdDeps, releaseDue, startReadServer } from '@ouro.bot/shepherd';
import { appLiveness, DEFAULT_APP, openApp, openMemory, openVerdict, realDeps, relaunchAdmission, RELAUNCH_CEILING, RELAUNCH_FLOOR_MB, readAppHold, setAppHold, tellHold, clearAppHold, appHoldFile } from '../src/copilot-app.mjs';

// relaunchAdmission is the one gate every relaunch path funnels through (the heartbeat, an OS-update restart, a login,
// a manual restart). It fails closed: a deliberate hold, or free memory below the floor, keeps the app down. This is the
// fix for the 2026-12-21 loop, where a relaunch reopened the app, the app restored its own 27 sessions, memory ballooned
// to the freeze point, a guard shed it, and the "crashed" that followed triggered the next relaunch. (housesitter#1343)

test('relaunchAdmission: a hold refuses the relaunch, and says how to release it', () => {
  const a = relaunchAdmission({ held: true, why: 'incident: keep the app down until Ari cuts the restore set', pressure: 1, availableMB: 999_999 });
  assert.equal(a.allow, false);
  assert.equal(a.reason, 'held');
  assert.match(a.why, /held down/);
  assert.match(a.why, /incident: keep the app down/);
  assert.match(a.why, /--release-app/);
});

test('relaunchAdmission: ample memory and no hold allows the relaunch', () => {
  assert.deepEqual(relaunchAdmission({ held: false, pressure: 1, availableMB: RELAUNCH_FLOOR_MB }), { allow: true });
  assert.deepEqual(relaunchAdmission({ held: false, pressure: 1, availableMB: RELAUNCH_FLOOR_MB + 1 }), { allow: true });
});

test('relaunchAdmission: available memory below the floor refuses, because the app reopens its own sessions on launch', () => {
  const a = relaunchAdmission({ held: false, pressure: 1, availableMB: RELAUNCH_FLOOR_MB - 1 });
  assert.equal(a.allow, false);
  assert.equal(a.reason, 'low-memory');
  assert.equal(a.availableMB, RELAUNCH_FLOOR_MB - 1);
  assert.equal(a.floorMB, RELAUNCH_FLOOR_MB);
  assert.match(a.why, /reopens its own sessions/);
});

test('relaunchAdmission: memory that cannot be read refuses, and the next look tries again', () => {
  assert.equal(relaunchAdmission({ held: false, availableMB: null }).reason, 'low-memory');
  assert.equal(relaunchAdmission({}).allow, false);
  assert.equal(relaunchAdmission({ held: true, availableMB: null }).reason, 'held');
});

test('relaunchAdmission: memory pressure refuses however much memory reads as available, and so does a level that cannot be read', () => {
  assert.equal(relaunchAdmission({ availableMB: 999_999, pressure: 2 }).reason, 'low-memory');
  assert.match(relaunchAdmission({ availableMB: 999_999, pressure: 4 }).why, /level 4/);
  assert.equal(relaunchAdmission({ availableMB: 999_999, pressure: null }).reason, 'low-memory');
});

// A vm_stat reading, as the mini prints it (16 KB pages).
const vm = (freeGB, inactiveGB) => `Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: ${Math.round(freeGB * 65536)}.\nPages active: 1280164.\nPages inactive: ${Math.round(inactiveGB * 65536)}.\n`;
test('drill, 2026-12-21 22:14Z: 0.1 GB free with 31 GB of file cache inactive and normal pressure opens the app', () => {
  const night = openMemory(vm(0.1, 31), '1\n');
  assert.deepEqual(night, { availableMB: 31846, pressure: 1 });
  assert.equal(relaunchAdmission(night).allow, true);
  assert.equal(relaunchAdmission(openMemory(vm(0.1, 31), '2\n')).allow, false);
  assert.equal(relaunchAdmission(openMemory(vm(0.1, 5), '1\n')).allow, false);
  assert.deepEqual(openMemory('', ''), { availableMB: null, pressure: null });
});

test('relaunchAdmission: at the ceiling it refuses however much memory is free', () => {
  assert.equal(relaunchAdmission({ pressure: 1, availableMB: 999_999, opens: RELAUNCH_CEILING }).reason, 'ceiling');
  assert.equal(relaunchAdmission({ pressure: 1, availableMB: 999_999, opens: RELAUNCH_CEILING - 1 }).allow, true);
});

test('relaunchAdmission: a hold beats low memory and ample memory alike (held is checked first)', () => {
  assert.equal(relaunchAdmission({ held: true, availableMB: 0 }).reason, 'held');
  assert.equal(relaunchAdmission({ held: true, availableMB: 10_000_000 }).reason, 'held');
});

test('app-hold marker: set, read, and clear round-trip in an isolated state dir', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-hold-'));
  try {
    assert.deepEqual(readAppHold(dir), { held: false });
    const rec = setAppHold('incident 2026-12-21', dir);
    assert.equal(rec.held, true);
    assert.equal(rec.why, 'incident 2026-12-21');
    assert.match(rec.since, /^\d{4}-\d{2}-\d{2}T/);
    assert.ok(fs.existsSync(appHoldFile(dir)));

    const read = readAppHold(dir);
    assert.equal(read.held, true);
    assert.equal(read.why, 'incident 2026-12-21');
    assert.equal(read.since, rec.since);

    clearAppHold(dir);
    assert.deepEqual(readAppHold(dir), { held: false });
    assert.equal(fs.existsSync(appHoldFile(dir)), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('app-hold marker: clearing a hold that was never set is a no-op, not an error', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-hold-'));
  try {
    assert.deepEqual(clearAppHold(dir), { held: false });
    assert.deepEqual(readAppHold(dir), { held: false });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// A pretend Mac at a pretend time, with the real hold and count files in a folder of its own.
function mac(t, { up = false, availableMB = 30000 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-gate-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const w = { dir, up, availableMB, at: Date.parse("2026-12-21T12:00:00Z"), opened: [], told: [] };
  w.deps = { ...realDeps({ state: dir, home: dir, copilotHome: dir }), now: () => w.at, memory: async () => ({ availableMB: w.availableMB, pressure: w.pressure ?? 1 }), appDir: () => '/A.app', appExe: async () => 'app',
    ps: async () => (w.up ? [{ pid: 9, ppid: 1, command: '/A.app/Contents/MacOS/app' }] : []), open: async (app, o) => { w.opened.push(o); return { code: 0, stderr: '' }; }, tell: async (m) => { w.told.push(m); return { ok: w.deliver !== false }; } };
  return w;
}

test('drill, 2026-12-21: with that day\'s times and free memory, the third relaunch in an hour is refused, held and told once', async (t) => {
  const w = mac(t);
  const got = [];
  for (const [at, availableMB] of [['19:35', 30000], ['20:13', 16736], ['20:21', 22952], ['20:37', 7364], ['22:00', 30000]]) {
    w.at = Date.parse(`2026-12-21T${at}:00Z`); w.availableMB = availableMB;
    got.push((await openApp(w.deps, DEFAULT_APP, { by: 'heartbeat' })).refused || 'opened');
  }
  assert.deepEqual(got, ['opened', 'opened', 'ceiling', 'held', 'held']);
  assert.equal(w.opened.length, 2);
  assert.equal(w.told.length, 1);
  assert.match(w.told[0], /stopped reopening GitHub Copilot.*--release-app/);
  clearAppHold(w.dir);
  assert.equal((await openApp(w.deps, DEFAULT_APP, {})).code, 0, 'releasing the hold opens it again');
});

test('a hold message the agent did not take is tried again until it does, then never again', async (t) => {
  const w = mac(t);
  w.deliver = false;
  for (let i = 0; i < 3; i++) await openApp(w.deps, DEFAULT_APP, {});
  assert.equal(w.told.length, 1);
  await tellHold(w.deps);
  assert.equal(w.told.length, 1, 'not every pass');
  w.at += 300000; w.deliver = true;
  await tellHold(w.deps);
  w.at += 900000;
  await tellHold(w.deps);
  assert.equal(w.told.length, 2);
  assert.equal(readAppHold(w.dir).held, true);
});

test('a rehearsal on another app that reaches the ceiling does not hold the Copilot app', async (t) => {
  const w = mac(t);
  for (let i = 0; i < 3; i++) await openApp(w.deps, 'Stand In', {});
  assert.equal((await openVerdict(w.deps, 'Stand In')).reason, 'held');
  assert.equal((await openVerdict(w.deps, DEFAULT_APP)).allow, true);
});

test('openApp: low memory refuses without holding, so it opens once there is room', async (t) => {
  const w = mac(t, { availableMB: 7364 });
  assert.equal((await openApp(w.deps, DEFAULT_APP, {})).refused, 'low-memory');
  assert.equal(readAppHold(w.dir).held, false);
  w.availableMB = 9000;
  assert.equal((await openApp(w.deps, DEFAULT_APP, {})).code, 0);
});

test('openApp: showing the window of a running app is not an opening: no gate, no count', async (t) => {
  const w = mac(t, { up: true, availableMB: 100 });
  setAppHold('x', w.dir);
  assert.equal((await openApp(w.deps, DEFAULT_APP, { background: false })).code, 0);
  assert.equal((await openVerdict(w.deps)).opens, 0);
});

test('openApp stages overdue timers before a cold start and keeps a failed admission pending', async (t) => {
  const w = mac(t);
  let stages = 0;
  w.deps.stageCatchUp = () => {
    assert.equal(w.opened.length, 0);
    if (++stages === 1) throw new Error('schedule state unavailable');
  };
  const held = await openApp(w.deps, DEFAULT_APP, { by: 'login' });
  assert.equal(held.refused, 'automation-catch-up');
  assert.match(held.stderr, /schedule state unavailable/);
  assert.ok(w.deps.openWanted.get());
  assert.equal(w.opened.length, 0);
  assert.equal((await openVerdict(w.deps)).opens, 0);
  assert.equal((await openApp(w.deps, DEFAULT_APP, { by: 'heartbeat' })).code, 0);
  assert.equal(w.deps.openWanted.get(), false);
  w.up = true;
  await openApp(w.deps, DEFAULT_APP, {});
  assert.equal(stages, 2);
});

test('the enrolled opener and resident share a real queue without touching a pre-existing pause', async (t) => {
  const w = mac(t);
  const copilotHome = path.join(w.dir, '.copilot');
  fs.mkdirSync(copilotHome);
  fs.mkdirSync(path.join(w.dir, '.config', 'shepherd'), { recursive: true });
  fs.writeFileSync(path.join(w.dir, '.config', 'shepherd', 'stuck-resume.json'), '{"enabled":true}');
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  const db = new DatabaseSync(path.join(copilotHome, 'data.db'));
  const app = shepherdDeps({ copilotHome, state: path.join(w.dir, 'state') });
  app.capacity = () => ({ total: 16 * 2 ** 30, free: 12 * 2 ** 30, webBytes: 0, live: 0, running: [] });
  const server = await startReadServer(app, { catchUp: true, canResume: () => true });
  try {
    db.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY, execution_location TEXT, archived_at TEXT, is_running INTEGER, was_interrupted INTEGER);
      CREATE TABLE session_automations(id TEXT PRIMARY KEY, session_id TEXT, paused_at TEXT, next_run_at TEXT, execution TEXT, updated_at TEXT);
      CREATE TABLE workspaces(id TEXT PRIMARY KEY, session_id TEXT, host_id TEXT, archived_at TEXT, explicitly_opened INTEGER, updated_at TEXT);
      CREATE TABLE app_state(key TEXT PRIMARY KEY, value TEXT);
      INSERT INTO sessions VALUES ('one', 'local', NULL, 0, 0);
      INSERT INTO session_automations VALUES ('due', 'one', NULL, '2020-01-01T00:00:00Z', 'session', 'v1'),
        ('paused', 'one', '2020-01-02T00:00:00Z', '2020-01-01T00:00:00Z', 'session', 'v1')`);
    const count = () => db.prepare('SELECT count(*) AS n FROM session_automations WHERE paused_at IS NULL').get().n;
    w.deps.stageCatchUp = realDeps({ state: w.dir, home: w.dir, copilotHome }).stageCatchUp;
    w.deps.open = async () => {
      assert.equal(count(), 0);
      return { code: 0 };
    };
    assert.equal((await openApp(w.deps, DEFAULT_APP, { by: 'login' })).code, 0);
    assert.equal(releaseDue(app).released, 1);
    assert.equal(count(), 1);
    assert.equal(db.prepare("SELECT paused_at FROM session_automations WHERE id='paused'").get().paused_at, '2020-01-02T00:00:00Z');
  } finally {
    await server.close();
    db.close();
  }
});

test('every open goes through the gate: deps.open is called in openApp and nowhere else', () => {
  const src = new URL('../src/', import.meta.url);
  const calls = ['copilot-app.mjs', 'heartbeat.mjs', 'os-update.mjs', 'plugin-updates.mjs', 'app-bloat.mjs', 'steer.mjs', 'laptop-arrival.mjs'].flatMap((f) => fs.readFileSync(new URL(f, src), 'utf8').match(/deps\.open\(/g) || []);
  assert.equal(calls.length, 1);
  const raw = fs.readdirSync(src).filter((f) => f.endsWith('.mjs')).flatMap((f) => fs.readFileSync(new URL(f, src), 'utf8').match(/run\('\/usr\/bin\/open'/g) || []);
  assert.equal(raw.length, 1);
});

test('the app is up only when its own process holds memory: a watcher that names it, or a job\'s file, is no proof', async () => {
  const dir = '/Applications/GitHub Copilot.app', exe = `${dir}/Contents/MacOS/github`;
  const deps = (procs, mb) => ({ appDir: () => dir, ps: async () => procs, startedAt: async () => 1000, footprintMb: async () => mb });
  const watcher = { pid: 5, ppid: 1, command: `bash -c while pgrep -f ${exe}; do sleep 5; done` };
  assert.deepEqual(await appLiveness(deps([watcher], 900)), { app: DEFAULT_APP, alive: false, pid: null, footprint_mb: null });
  const up = await appLiveness(deps([watcher, { pid: 9, ppid: 1, command: exe }], 900));
  assert.equal(up.alive, true); assert.equal(up.pid, 9); assert.equal(up.footprint_mb, 900);
  assert.equal((await appLiveness(deps([{ pid: 9, ppid: 1, command: exe }], null))).alive, null);
});
