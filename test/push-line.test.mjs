// The root job that keeps the line to Apple's push service open. What it does on the wire is in test/test_push_line.py. Only the last test runs it as root, on a Mac nobody uses.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { jobText, PLIST, pushLineProblem, setPushLineJob } from '../src/push-line.mjs';

test("the plist holds the whole program, so root runs nothing a user can edit", { skip: process.platform !== 'darwin' && 'needs macOS' }, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-line-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'job.plist'), jobText());
  const job = JSON.parse(spawnSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', path.join(dir, 'job.plist')], { encoding: 'utf8' }).stdout);
  assert.equal(job.EnvironmentVariables.PUSH_LINE, fs.readFileSync(new URL('../src/push_line.py', import.meta.url), 'utf8'));
  assert.equal(job.KeepAlive, true);
  assert.ok(!JSON.stringify(job.ProgramArguments).includes(os.homedir()));
  const help = spawnSync(job.ProgramArguments[0], [...job.ProgramArguments.slice(1), '--help'], { env: job.EnvironmentVariables, encoding: 'utf8' });
  assert.match(help.stdout, /--quiet/, help.stderr);
});

test("the fleet page hears when nothing keeps the line open, and nothing while the job runs", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-line-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'job.plist'), launchd = (status, stdout = '') => () => ({ status, stdout });
  const known = path.join(dir, 'known'), said = (run) => pushLineProblem({ file, known, run, platform: 'darwin' });
  assert.match(said(), /nothing keeps its line to Apple open: run housesitter/);
  fs.writeFileSync(file, 'a job');
  assert.match(said(launchd(113)), /isn't loaded: run housesitter/);
  assert.match(said(launchd(0, 'system/x = {\n\tstate = spawn scheduled\n\tlast exit code = 1\n')), /isn't running: see \/var\/log/);
  const running = launchd(0, 'system/x = {\n\tstate = running\n\tlast exit code = (never exited)\n');
  assert.match(said(running), /isn't listening: see/);
  fs.writeFileSync(known, '');
  assert.equal(said(running), null);
  fs.utimesSync(known, new Date(Date.now() - 11 * 60000), new Date(Date.now() - 11 * 60000));
  assert.match(said(running), /isn't listening: see/);
  assert.ok(fs.readFileSync(new URL('../src/push_line.py', import.meta.url), 'utf8').includes('"/var/run/bot.ouro.housesitter.push-line.json"'));
  assert.equal(pushLineProblem({ file: '/nowhere', platform: 'linux' }), null);
});

test('on a real Mac', { skip: !process.env.REAL_MEMORY && 'set REAL_MEMORY=1 on a Mac nobody uses' }, (t) => {
  t.after(() => setPushLineJob({ remove: true }));
  assert.deepEqual(setPushLineJob(), { ok: true, changed: true });
  assert.equal(fs.statSync(PLIST).uid, 0);
  assert.equal(pushLineProblem(), null);
  assert.deepEqual(setPushLineJob({ run: (c, a, o) => c.endsWith('sudo') ? assert.fail('nothing to change') : spawnSync(c, a, o) }), { ok: true, changed: false });
  assert.match(fs.readFileSync('/var/log/housesitter-push-line.log', 'utf8'), /"started".*\n.*"on": "en/, 'it found the network and listens');
  assert.deepEqual(setPushLineJob({ remove: true }), { ok: true, changed: true });
  assert.match(pushLineProblem(), /nothing keeps/);
});
