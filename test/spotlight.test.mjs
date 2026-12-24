// The job that keeps Spotlight out of agents' folders, run against a stand-in list and home folder, never the real ones.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { jobText, SCRIPT, setSpotlightJob, spotlightProblem } from '../src/spotlight.mjs';
import { record } from '../src/check-in.mjs';

const buddy = '/usr/libexec/PlistBuddy';
const temp = (t) => { const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hs-spotlight-'))); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };

test('the job lists hidden folders and folders with a checkout, leaves the rest, and puts back a cleared list', { skip: !fs.existsSync(buddy) && 'needs macOS' }, (t) => {
  const dir = temp(t), home = path.join(dir, 'home'), list = path.join(dir, 'list.plist'), kicked = path.join(dir, 'kicked');
  for (const d of ['.cache', '.Trash', 'code/app/.git', 'work trees/a/b/.git', 'Documents/repo/.git', 'Notes/2026', 'Library/Caches', 'Library/Application Support/housesitter', 'Library/Application Support/Mail', 'odd"name/.git']) fs.mkdirSync(path.join(home, d), { recursive: true });
  fs.symlinkSync(path.join(home, 'Documents'), path.join(home, '.link'));
  fs.writeFileSync(path.join(dir, 'launchctl'), `#!/bin/sh\necho "$@" >> '${kicked}'\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'killall'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const run = () => spawnSync('/bin/sh', ['-c', SCRIPT, 'sh', list, home, path.join(dir, 'pending')], { encoding: 'utf8', env: { PATH: `${dir}:/usr/bin:/bin` } });
  const kicks = () => fs.existsSync(kicked) ? fs.readFileSync(kicked, 'utf8').trim().split('\n').length : 0;
  const listed = () => execFileSync(buddy, ['-c', 'Print :Exclusions', list], { encoding: 'utf8' }).split('\n').slice(1, -2).map((l) => l.trim());

  assert.equal(run().status, 1, 'no list yet is a failure the check-in can report');
  assert.equal(fs.existsSync(list), false);
  const empty = '<?xml version="1.0"?><plist version="1.0"><dict><key>Exclusions</key><array><string>/mine</string></array><key>Other</key><true/></dict></plist>';
  fs.writeFileSync(list, empty, { mode: 0o600 });
  assert.equal(run().status, 0);
  const first = listed();
  assert.deepEqual(first.filter((d) => d.startsWith(home)).map((d) => d.slice(home.length + 1)), ['Library/Caches', 'Library/Application Support/housesitter', '.cache', 'code', 'work trees']);
  assert.ok(first.includes('/mine') && first.includes('/private/tmp'));
  assert.equal(kicks(), 1);
  run();
  assert.deepEqual([listed(), kicks()], [first, 1], 'a list that has everything is left alone, and Spotlight is not restarted');
  fs.writeFileSync(list, empty.replace(/<key>Exclusions.*<\/array>/, ''));
  assert.equal(run().status, 0);
  assert.deepEqual([listed(), kicks()], [first.filter((d) => d !== '/mine'), 2]);
  assert.equal(fs.statSync(list).mode & 0o777, 0o600);

  fs.writeFileSync(list, empty);
  fs.chmodSync(list, 0o400);
  const locked = run();
  assert.deepEqual([locked.status, kicks()], [1, 2], 'a list that cannot be saved is a failure, though PlistBuddy says otherwise');
  assert.match(locked.stdout, /could not add/);
  fs.chmodSync(list, 0o600);
  const works = fs.readFileSync(path.join(dir, 'launchctl'));
  fs.writeFileSync(path.join(dir, 'launchctl'), '#!/bin/sh\nexit 1\n');
  assert.deepEqual([run().status, run().status], [1, 1], 'a restart Spotlight still needs is not forgotten by the next run');
  fs.writeFileSync(path.join(dir, 'launchctl'), works);
  assert.deepEqual([run().status, kicks(), run().status, kicks()], [0, 3, 0, 3]);
});

test('the check-in reports a job that is missing, not loaded or failing, and nothing else', (t) => {
  const file = path.join(temp(t), 'job.plist'), ok = { status: 0, stdout: '\tlast exit code = 0\n' };
  const asked = (r) => spotlightProblem({ file, platform: 'darwin', run: () => r });
  assert.match(asked(ok), /^nothing keeps.*fleet check-in --install/);
  fs.writeFileSync(file, 'a job');
  assert.equal(asked(ok), null);
  assert.equal(asked({ status: 0, stdout: '\tlast exit code = (never exited)\n' }), null);
  assert.match(asked({ status: 113, stdout: '' }), /isn't loaded/);
  const failing = asked({ status: 0, stdout: '\tlast exit code = 1\n' });
  assert.match(failing, /fails \(exit 1\)/);
  assert.deepEqual(record({ hostname: 'x', freeGb: 200, spotlight: failing }).problems, [failing]);
});

test('installing gives sudo the password on stdin only, changes nothing on a Mac that has the job, replaces an older one, and says why it failed', (t) => {
  const file = path.join(temp(t), 'job.plist');
  const calls = [];
  const set = (o, r = { status: 0 }) => setSpotlightJob({ platform: 'darwin', file, problem: () => null, run: (...a) => { calls.push(a); return r; }, ...o });
  assert.deepEqual(set({ password: () => 'hunter2' }), { ok: true, changed: true });
  const [, args, opts] = calls[0];
  assert.equal(opts.input, 'hunter2\n');
  assert.ok(!args.join(' ').includes('hunter2'));
  fs.writeFileSync(file, jobText());
  assert.deepEqual(set({ password: () => assert.fail('no need to read it') }), { ok: true, changed: false });
  fs.writeFileSync(file, 'an older job');
  assert.deepEqual(set({ remove: true, file: '/no/such/job' }), { ok: true, changed: false });
  assert.equal(calls.length, 1);
  assert.deepEqual(set({ env: {} }, { status: 1, stderr: 'sudo: a password is required\n' }), { ok: false, changed: false, why: 'sudo: a password is required' });
  assert.equal(calls[1][2].stdio[0], 'inherit', 'sudo asks in the terminal');
  assert.equal(calls[1][1][0], '/bin/sh');
  set({ env: { SUDO_ASKPASS: '/helper' } });
  assert.equal(calls[2][1][0], '-A');
});
