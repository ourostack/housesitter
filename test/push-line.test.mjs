// The root job that keeps the line to Apple's push service open. What it does on the wire is in test/test_push_line.py. Only the last test runs it as root, on a Mac nobody uses.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { command, jobText, keptByHand, PLIST, pushLineCommand, pushLineFinding, pushLineProblem, setPushLineJob, workMac, workMacKept } from '../src/push-line.mjs';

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
  assert.match(said(launchd(0, 'system/x = {\n\tstate = spawn scheduled\n\tlast exit code = 1\n')), /isn't running: run housesitter push-line --install on it, and see \/var\/log/);
  const running = launchd(0, 'system/x = {\n\tstate = running\n\tlast exit code = (never exited)\n');
  assert.match(said(running), /isn't listening: run housesitter push-line --install/);
  fs.writeFileSync(known, '');
  assert.equal(said(running), null);
  assert.equal(said(launchd(null)), null, 'launchd was too slow to answer, and the program still listens');
  fs.utimesSync(known, new Date(Date.now() - 11 * 60000), new Date(Date.now() - 11 * 60000));
  assert.match(said(running), /isn't listening: run housesitter push-line --install/);
  assert.ok(fs.readFileSync(new URL('../src/push_line.py', import.meta.url), 'utf8').includes('"/var/run/bot.ouro.housesitter.push-line.json"'));
  assert.equal(pushLineProblem({ file: '/nowhere', platform: 'linux' }), null);
});

test('a work Mac is one the person marked, or one with no mark that an organisation manages', () => {
  const mdm = (stdout) => ({ platform: 'darwin', run: () => ({ status: 0, stdout }) });
  const yes = mdm('Enrolled via DEP: No\nMDM enrollment: Yes (User Approved)\n'), no = mdm('Enrolled via DEP: No\nMDM enrollment: No\n');
  assert.match(workMac('work', no).why, /--kind work/);
  assert.deepEqual(workMac('personal', yes), { why: null, unsaid: false });
  assert.match(workMac(undefined, yes).why, /an organisation manages it/);
  assert.deepEqual(workMac(undefined, no), { why: null, unsaid: false });
  assert.deepEqual(workMac(undefined, { platform: 'darwin', run: () => ({ status: null, error: new Error('timed out') }) }), { why: null, unsaid: true });
});

test('the check-in asks macOS once a day, and goes by its last answer when it gives none', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-line-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'new', 'work-mac.json'), hour = 3600000, managed = { why: 'an organisation manages it', unsaid: false }, none = { why: null, unsaid: true };
  let asked = 0;
  const at = (now, answer) => workMacKept(undefined, { file, now: now * hour, ask: () => { asked++; return answer; } });
  assert.deepEqual([at(0, none), at(0.5, managed), asked], [none, none, 1]);
  assert.deepEqual([at(1, managed), at(24, none), asked], [managed, managed, 2]);
  assert.deepEqual([at(25, none), at(25.5, none), asked], [managed, managed, 3]);
  assert.deepEqual([at(26, { why: null, unsaid: false }).why, asked], [null, 4]);
  assert.match(workMacKept('work', { file }).why, /--kind work/);
  assert.equal(workMacKept(undefined, { file: path.join(file, 'x'), ask: () => managed }), managed, 'an answer that cannot be saved still counts');
});

test('a work Mac that has the job is told to take it off, and one macOS did not answer for is told nothing', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-line-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'job.plist'), at = { file, problem: () => 'a problem' };
  assert.equal(pushLineFinding({ why: 'work' }, at), null);
  fs.writeFileSync(file, 'a job');
  assert.match(pushLineFinding({ why: 'work' }, at), /has the job .*: run housesitter push-line --uninstall/);
  assert.equal(pushLineFinding({ unsaid: true }, at), null);
  assert.equal(pushLineFinding({}, at), 'a problem');
});

test('the command changes a Mac only when it may, and remembers that it was asked', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-line-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const note = path.join(dir, 'new', 'by-hand'), file = path.join(dir, 'job.plist'), did = [];
  const run = (o, is = { why: null, unsaid: false }, problem = null) => pushLineCommand(o, { platform: 'darwin', note, file, checksIn: () => false, mac: () => is, finding: () => problem, set: (s) => { did.push(s); return { ok: true, changed: true }; } });
  assert.match(run({ install: true }, { why: 'it is marked --kind work' }).why, /nothing was installed: this is a work Mac/);
  assert.match(run({ install: true }, { why: 'managed' }, 'it has the job: run housesitter push-line --uninstall').why, /--uninstall/);
  assert.match(run({ install: true }, { why: null, unsaid: true }).why, /macOS did not say/);
  assert.equal(run({ install: true, uninstall: true }).refused, 'input-invalid');
  assert.equal(pushLineCommand({ install: true }, { platform: 'linux' }).refused, 'action-failed');
  assert.deepEqual(run({}, { why: 'managed' }), { ok: true, changed: false, problem: null, work_mac: 'managed' });
  assert.equal(run({}, { why: null, unsaid: true }).ok, false);
  assert.deepEqual(did, []);
  assert.ok(!fs.existsSync(note));
  assert.deepEqual(run({ install: true }), { ok: true, changed: true, problem: null, work_mac: null });
  assert.ok(fs.existsSync(note));
  run({ uninstall: true }, { why: 'managed' });
  assert.deepEqual(did, [{ remove: false }, { remove: true }]);
});

test('a check-in leaves the job only when it was installed by itself and is still there', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-line-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const at = { file: path.join(dir, 'job.plist'), note: path.join(dir, 'by-hand') }, personal = { why: null, unsaid: false };
  const sudo = (ends) => (c, args) => { const text = args.at(-3); if (text && ends === 0) fs.writeFileSync(at.file, text); else fs.rmSync(at.file, { force: true }); return { status: ends, stderr: 'no' }; };
  const set = (o, ends = 0) => setPushLineJob({ ...at, platform: 'darwin', env: {}, problem: () => 'broken', run: sudo(ends), ...o });
  const install = (checksIn, ends) => pushLineCommand({ install: true }, { ...at, platform: 'darwin', checksIn: () => checksIn, mac: () => personal, finding: () => null, set: (o) => set(o, ends) });
  const kept = () => keptByHand(personal, at);
  set({}); install(true);
  assert.equal(kept(), false, "repairing a check-in's job leaves it the check-in's");
  set({ remove: true }); install(false);
  assert.equal(kept(), true);
  install(false);
  assert.equal(kept(), true, 'a repair keeps it');
  assert.equal(keptByHand({ why: 'work' }, at), false);
  install(false, 1);
  assert.equal(kept(), false, 'the repair failed and took the job away');
  set({});
  assert.equal(kept(), false, 'a check-in put it back');
  set({ remove: true }); install(false); set({ remove: true });
  assert.equal(fs.existsSync(at.note), false);
});

test('a Mac without Housesitter is told the whole command', () => {
  assert.equal(command('file:///Users/x/.npm/_npx/0a/node_modules/housesitter/src/push-line.mjs'), "npx --yes 'github:ourostack/housesitter#semver:*' push-line");
  assert.equal(command(), 'housesitter push-line');
});

const BIN = fileURLToPath(new URL('../bin/housesitter.mjs', import.meta.url));
const cli = (kind, ...args) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-line-')), config = path.join(dir, 'config.json');
  fs.writeFileSync(config, JSON.stringify({ fleet: { kind } }));
  try { return spawnSync(process.execPath, [BIN, 'push-line', ...args], { encoding: 'utf8', env: { ...process.env, HOUSESITTER_CONFIG: config } }); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
};

test('on a real Mac', { skip: !process.env.REAL_MEMORY && 'set REAL_MEMORY=1 on a Mac nobody uses' }, (t) => {
  t.after(() => setPushLineJob({ remove: true }));
  assert.deepEqual(setPushLineJob(), { ok: true, changed: true });
  assert.equal(fs.statSync(PLIST).uid, 0);
  assert.equal(pushLineProblem(), null);
  assert.deepEqual(setPushLineJob({ run: (c, a, o) => c.endsWith('sudo') ? assert.fail('nothing to change') : spawnSync(c, a, o) }), { ok: true, changed: false });
  assert.match(fs.readFileSync('/var/log/housesitter-push-line.log', 'utf8'), /"started".*\n.*"on": "en/, 'it found the network and listens');
  assert.deepEqual(setPushLineJob({ remove: true }), { ok: true, changed: true });
  assert.match(pushLineProblem(), /nothing keeps/);
  // The same by hand, on a Mac with no KVM and no Tailscale.
  const before = cli('personal');
  assert.equal(before.status, 3, before.stderr);
  assert.match(before.stdout, /nothing keeps its line to Apple open/);
  const put = cli('personal', '--install');
  assert.equal(put.status, 0, put.stderr);
  assert.match(put.stdout, /^installed: /);
  assert.deepEqual(JSON.parse(cli('personal', '--json').stdout), { ok: true, changed: false, problem: null, work_mac: null });
  const work = cli('work');
  assert.equal(work.status, 3);
  assert.match(work.stdout, /it has the job .*--uninstall/);
  assert.equal(cli('work', '--install').status, 1);
  assert.match(cli('personal', '--uninstall').stdout, /^removed the job/);
});
