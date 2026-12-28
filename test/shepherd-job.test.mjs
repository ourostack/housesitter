// Shepherd on a Mac that updates Housesitter by itself, with a temp home and a fake launchctl.
import './setup.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { currentLink, updaterLabel } from '../src/deploy.mjs';
import { agentPath, installAgent } from '../src/recovery.mjs';
import { doctorShepherd, installShepherd, shepherdJob, shepherdProblems } from '../src/shepherd-job.mjs';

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
    return { ok: true };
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
  const missing = await look(async () => ({ code: 0, stdout: '' }));
  assert.match(shepherdProblems(missing).join(), /isn't installed: run housesitter doctor/);
  assert.match(doctorShepherd(missing).join('\n'), /✗ not installed.*\n.*deploy shepherd --install/);
  const unknown = await look(async () => { throw new Error('busy'); });
  assert.deepEqual([shepherdProblems(unknown), doctorShepherd(unknown)], [[], []]);
});
