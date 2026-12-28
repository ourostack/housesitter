// The root job that clears macOS's paused marks. Only the last test runs it as root, on a Mac nobody uses.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { clearMarks, jobText, PLIST, SCRIPT, setMarksJob, whatOf } from '../src/memory-marks.mjs';

const temp = (t) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-marks-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };

test('only an app that macOS alone paused is resumed; one stopped on purpose or debugged stays, also with an old mark', () => {
  const said = (flags, status) => { const b = Buffer.alloc(136); b.writeUInt32LE(flags, 0); b.writeUInt32LE(status, 4); return whatOf(b.toString('base64')); };
  assert.deepEqual([said(0x1014, 2), said(0x1014, 4), said(0x1016, 2), said(0x14, 2), said(0x14, 4), said(0xffffefff, 4)], ['resume', 'leave', 'leave', null, null, null]);
});

test('it does nothing unless it was asked within five minutes, and a mark that stays is a failure', { skip: process.platform !== 'darwin' && 'needs macOS' }, (t) => {
  const dir = temp(t), ask = path.join(dir, 'ask'), done = path.join(dir, 'done');
  const run = (clear) => spawnSync('/bin/sh', ['-c', SCRIPT, 'sh', ask, done, `function run(pids) { return ${JSON.stringify(clear)}; }`], { encoding: 'utf8' });
  const old = new Date(Date.now() - 6 * 60000);
  assert.deepEqual([run('1 was resumed').stdout, fs.existsSync(done)], ['', false]);
  fs.writeFileSync(ask, ''); fs.utimesSync(ask, old, old);
  assert.deepEqual([run('1 was resumed').stdout, fs.existsSync(done)], ['', false]);
  fs.writeFileSync(ask, 'x');
  const r = run('1 was resumed');
  assert.deepEqual([r.status, fs.existsSync(done)], [0, true]);
  assert.match(r.stdout, /launchd \(1\) was resumed/);
  assert.deepEqual([run('').status, run('1 was left as it is: it was stopped on purpose').status, run('1 could not be resumed: error 1').status, run('1 is still marked').status], [0, 0, 1, 1]);
});

test('the asker waits until the job has run, and not for ever', async (t) => {
  const dir = temp(t), plist = path.join(dir, 'plist'), ask = path.join(dir, 'new', 'ask'), done = path.join(dir, 'done');
  let slept = 0;
  const go = (sleep) => clearMarks({ plist, ask, done, ms: 5000, sleep: async () => { slept += 1; sleep?.(); } });
  assert.deepEqual([await go(), fs.existsSync(ask)], [false, false], 'without the job there is nobody to ask');
  fs.writeFileSync(plist, 'a job');
  assert.equal(await go(() => { if (slept === 2) fs.writeFileSync(done, ''); }), true);
  assert.deepEqual([slept, fs.existsSync(ask)], [2, true]);
  assert.equal(await go(), true);
  assert.equal(slept, 12);
});

test('on a real Mac', { skip: !process.env.REAL_MEMORY && 'set REAL_MEMORY=1 on a Mac nobody uses' }, async (t) => {
  t.after(() => setMarksJob({ remove: true }));
  assert.deepEqual(setMarksJob(), { ok: true, changed: true });
  assert.equal(fs.statSync(PLIST).uid, 0);
  assert.deepEqual(setMarksJob({ run: (c, a, o) => c.endsWith('sudo') ? assert.fail('nothing to change') : spawnSync(c, a, o) }), { ok: true, changed: false });
  assert.equal(execFileSync('/usr/bin/plutil', ['-lint', PLIST], { encoding: 'utf8' }).includes('OK'), true);
  const held = spawn('/bin/sleep', ['600']);
  t.after(() => held.kill('SIGKILL'));
  held.kill('SIGSTOP');
  const from = Date.now();
  assert.equal(await clearMarks(), true);
  t.diagnostic(`root's job answered in ${Date.now() - from} ms`);
  assert.ok(Date.now() - from < 60000, 'it answered');
  assert.match(execFileSync('/bin/ps', ['-o', 'stat=', '-p', String(held.pid)], { encoding: 'utf8' }), /^T/, 'a process a signal stopped has no mark and stays stopped');
  // The call itself, as root and on a process that has no mark: it is there, it is allowed, and it changes nothing.
  assert.equal(execFileSync('/usr/bin/sudo', ['/usr/bin/osascript', '-l', 'JavaScript', '-e', `ObjC.bindFunction("proc_clear_vmpressure", ["int", ["int"]]); $.proc_clear_vmpressure(${held.pid})`], { encoding: 'utf8' }).trim(), '0');
  assert.ok(jobText().includes('proc_clear_vmpressure'));
});
