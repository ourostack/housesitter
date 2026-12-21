import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { relaunchAdmission, RELAUNCH_FLOOR_MB, readAppHold, setAppHold, clearAppHold, appHoldFile } from '../src/copilot-app.mjs';

// relaunchAdmission is the one gate every relaunch path funnels through (the heartbeat, an OS-update restart, a login,
// a manual restart). It fails closed: a deliberate hold, or free memory below the floor, keeps the app down. This is the
// fix for the 2026-12-21 loop, where a relaunch reopened the app, the app restored its own 27 sessions, memory ballooned
// to the freeze point, a guard shed it, and the "crashed" that followed triggered the next relaunch. (housesitter#1343)

test('relaunchAdmission: a hold refuses the relaunch, and says how to release it', () => {
  const a = relaunchAdmission({ held: true, why: 'incident: keep the app down until Ari cuts the restore set', freeMB: 999_999 });
  assert.equal(a.allow, false);
  assert.equal(a.reason, 'held');
  assert.match(a.why, /held down/);
  assert.match(a.why, /incident: keep the app down/);
  assert.match(a.why, /--release-app/);
});

test('relaunchAdmission: ample free memory and no hold allows the relaunch', () => {
  assert.deepEqual(relaunchAdmission({ held: false, freeMB: RELAUNCH_FLOOR_MB }), { allow: true });
  assert.deepEqual(relaunchAdmission({ held: false, freeMB: RELAUNCH_FLOOR_MB + 1 }), { allow: true });
});

test('relaunchAdmission: free memory below the floor refuses, because the app reopens its own sessions on launch', () => {
  const a = relaunchAdmission({ held: false, freeMB: RELAUNCH_FLOOR_MB - 1 });
  assert.equal(a.allow, false);
  assert.equal(a.reason, 'low-memory');
  assert.equal(a.freeMB, RELAUNCH_FLOOR_MB - 1);
  assert.equal(a.floorMB, RELAUNCH_FLOOR_MB);
  assert.match(a.why, /reopens its own sessions/);
});

test('relaunchAdmission: unknown free memory (null) does not hold a relaunch back when not held', () => {
  // freeMB null means vm_stat could not be read; like resumeAdmission, a null reading never blocks (it would strand the
  // app on a read error). A hold still wins over a null reading.
  assert.deepEqual(relaunchAdmission({ held: false, freeMB: null }), { allow: true });
  assert.deepEqual(relaunchAdmission({}), { allow: true });
  assert.equal(relaunchAdmission({ held: true, freeMB: null }).allow, false);
});

test('relaunchAdmission: a hold beats low memory and ample memory alike (held is checked first)', () => {
  assert.equal(relaunchAdmission({ held: true, freeMB: 0 }).reason, 'held');
  assert.equal(relaunchAdmission({ held: true, freeMB: 10_000_000 }).reason, 'held');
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
