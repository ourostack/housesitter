// Shepherd on a Mac that updates Housesitter by itself, with a temp home and a fake launchctl.
import './setup.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { currentLink, updaterLabel } from '../src/deploy.mjs';
import { agentPath, installAgent } from '../src/recovery.mjs';
import { doctorShepherd, installShepherd, shepherdInstalled, shepherdJob, shepherdProblems } from '../src/shepherd-job.mjs';

const SHEPHERD = 'bot.ouro.shepherd', UPDATER = updaterLabel('shepherd');

function mac(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'shepherd-job-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const m = { home, loaded: [], deploys: 0, refuse: null, held: [] };
  const launchctl = async ([verb, , file]) => {
    if (verb !== 'bootstrap') return { code: 0, stdout: '', stderr: '' };
    const label = path.basename(file, '.plist');
    if (label === m.refuse) return { code: 5, stdout: '', stderr: 'Input/output error' };
    m.loaded.push(label);
    return { code: 0, stdout: '', stderr: '' };
  };
  const deployed = async () => {
    m.deploys++;
    if (m.broken) return { ok: false, detail: 'no network' };
    const bin = path.join(currentLink('shepherd', home), 'bin', 'shepherd.mjs');
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    fs.writeFileSync(bin, '');
    return { ok: true, ref: 'v9.9.9' };
  };
  m.add = (more) => installShepherd({ node: '/n/node', home, why: 'a test', updater: { label: UPDATER, program: ['x'], every: 3600, logName: 'u.log' }, deployed, install: (o) => installAgent({ ...o, launchctl, uid: 501, held: m.held, sleep: async () => {} }), ...more });
  m.has = (label) => fs.existsSync(agentPath(label, home));
  return m;
}

test('a Mac without Shepherd gets a release, the hourly update and a job that follows the live release', async (t) => {
  const m = mac(t);
  assert.equal((await m.add({ dry: true })).ok, true);
  assert.deepEqual([m.deploys, m.has(UPDATER), m.has(SHEPHERD)], [0, false, false]);
  assert.equal((await m.add()).ok, true);
  assert.deepEqual([m.deploys, m.loaded], [1, [UPDATER, SHEPHERD]]);
  const text = fs.readFileSync(agentPath(SHEPHERD, m.home), 'utf8');
  assert.match(text, /releases\/shepherd\/current\/bin\/shepherd\.mjs<\/string>\s*<string>watch</);
  assert.match(text, /<key>KeepAlive<\/key>\s*<true\/>/);
  m.loaded = [];
  await m.add();
  assert.deepEqual([m.deploys, m.loaded], [1, [UPDATER]], 'a running Shepherd is not restarted');
});

test('by itself, a release picked by hand stays and gets only the job, and an update that would not load is tried again', async (t) => {
  const m = mac(t);
  await m.add({ byItself: true });
  const again = () => { for (const l of [UPDATER, SHEPHERD]) fs.rmSync(agentPath(l, m.home), { force: true }); m.loaded = []; return m.add({ byItself: true }); };
  await again();
  assert.deepEqual([m.deploys, m.loaded], [1, [UPDATER, SHEPHERD]], 'a release nobody picked follows the newest');
  const log = path.join(m.home, 'Library', 'Logs', 'housesitter', 'deploys.jsonl');
  fs.mkdirSync(path.dirname(log), { recursive: true });
  fs.writeFileSync(log, '{"name":"shepherd","ok":true,"version":"1.0.0","picked":true}\n');
  assert.match(shepherdInstalled(await again()).join('\n'), /picked by hand/);
  assert.deepEqual([m.deploys, m.loaded], [1, [SHEPHERD]]);

  const n = mac(t);
  n.refuse = UPDATER;
  assert.equal((await n.add({ byItself: true })).ok, false);
  n.refuse = null;
  await n.add({ byItself: true });
  assert.deepEqual(n.loaded, [UPDATER, SHEPHERD]);
});

test('what fails is left for the next hour, and a job that is off on purpose stays off', async (t) => {
  const m = mac(t);
  m.broken = true;
  await assert.rejects(m.add(), /no network/);
  assert.deepEqual(m.loaded, []);
  m.broken = false; m.refuse = SHEPHERD;
  const r = await m.add();
  assert.equal(r.ok, false);
  assert.match(r.error, /tries again/);
  assert.equal(m.has(SHEPHERD), false, 'still missing, so the next hour adds it');
  m.refuse = null; m.held = [SHEPHERD];
  assert.match((await m.add()).shepherd.skipped, /off on purpose/);
  assert.equal(m.has(SHEPHERD), false);
});

test('the page and doctor say that agents get no messages, and nothing when launchd could not be asked', async (t) => {
  const m = mac(t);
  fs.mkdirSync(path.dirname(agentPath(SHEPHERD, m.home)), { recursive: true });
  fs.writeFileSync(agentPath(updaterLabel('housesitter'), m.home), '');
  const look = (launchctl) => shepherdJob({ home: m.home, uid: 501, held: [], launchctl });
  const file = path.join(m.home, 'shepherd-updates.json');
  const launchd = (jobs) => async ([verb, target]) => { const out = jobs[target.split('/').pop()]; return verb === 'print-disabled' ? { code: 0, stdout: '' } : { code: out ? 0 : 113, stdout: out ?? '' }; };
  const missing = await look(launchd({}));
  assert.match(shepherdProblems(missing, file).join(), /isn't installed: run housesitter doctor/);
  assert.match(doctorShepherd(missing).join('\n'), /✗ not installed.*\n.*deploy shepherd --install/);
  const adding = await look(launchd({ [updaterLabel('housesitter')]: '\tstate = running\n' }));
  assert.equal(adding.missing, true);
  assert.deepEqual(shepherdProblems(adding, file), [], 'no alarm while the hourly run is adding it');

  fs.writeFileSync(agentPath(SHEPHERD, m.home), '<key>KeepAlive</key><true/>');
  fs.writeFileSync(agentPath(UPDATER, m.home), '');
  const update = (runs, exit) => look(launchd({ [SHEPHERD]: '\tstate = running\n\tpid = 7\n', [UPDATER]: `\tstate = not running\n\truns = ${runs}\n\tlast exit code = ${exit}\n` }));
  assert.match(doctorShepherd(await update(3, 1)).join('\n'), /its hourly update doesn't: its last run exited 1/);
  const said = [];
  for (const [runs, exit] of [[3, 1], [3, 1], [4, 1], [4, 1], [5, 0], [6, 1]]) said.push(shepherdProblems(await update(runs, exit), file).length);
  assert.deepEqual(said, [0, 0, 1, 1, 0, 0], 'one bad update is a stumble, the second in a row is told');
  const unknown = await look(async () => { throw new Error('busy'); });
  assert.deepEqual([shepherdProblems(unknown, file), doctorShepherd(unknown)], [[], []]);
});

test('deploy shepherd --install --dry-run lists the release, the hourly update and the job, and writes nothing', (t) => {
  const m = mac(t);
  const live = path.join(currentLink('housesitter', m.home), 'bin', 'housesitter.mjs');
  fs.mkdirSync(path.dirname(live), { recursive: true });
  fs.writeFileSync(live, '');
  const r = spawnSync(process.execPath, [fileURLToPath(new URL('../bin/housesitter.mjs', import.meta.url)), 'deploy', 'shepherd', '--install', '--dry-run', '--why', 'a test'], { encoding: 'utf8', env: { ...process.env, HOME: m.home, HOUSESITTER_CONFIG: path.join(m.home, 'config.json') } });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /would put Shepherd.*newest release\n.*deploy-shepherd\.plist\n.*bot\.ouro\.shepherd\.plist/);
  assert.deepEqual([m.has(UPDATER), m.has(SHEPHERD)], [false, false]);
});

// Shepherd's clone is a folder without git here, so this stops before it could load anything on the Mac that runs the test.
const here = process.platform !== 'darwin' || spawnSync('/bin/launchctl', ['print', `gui/${process.getuid()}/${SHEPHERD}`]).status === 0;
test('the hourly update adds Shepherd from the release that just went live', { skip: here && 'needs a Mac without Shepherd' }, (t) => {
  const m = mac(t);
  fs.mkdirSync(path.join(m.home, 'code', 'shepherd'), { recursive: true });
  fs.mkdirSync(path.dirname(agentPath(SHEPHERD, m.home)), { recursive: true });
  fs.writeFileSync(agentPath(updaterLabel('housesitter'), m.home), '');
  const update = (job) => spawnSync(process.execPath, [fileURLToPath(new URL('../bin/housesitter.mjs', import.meta.url)), 'update-kvm', '--quiet'], { encoding: 'utf8', env: { ...process.env, HOME: m.home, HOUSESITTER_CONFIG: path.join(m.home, 'config.json'), HOUSESITTER_JOB: job } });
  assert.match(update('deploy').stderr, /Shepherd was not added: no git clone at/);
  assert.equal(update('').stderr, '');
});
