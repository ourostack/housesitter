// Whether anything cleans this Mac's disk, asked of a made-up launchd. house-agent.test.mjs runs the real commands.
import './setup.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { record } from '../src/check-in.mjs';
import { CHECK_IN, diskCleaner, doctorCleaner, dropCleaner, keepCleaner, sweepByHand } from '../src/disk-cleaner.mjs';
import { SWEEP } from '../src/recovery.mjs';

const FULL = 'bot.ouro.housesitter.disk-prune';
const ran = (exit = 0) => `x = {\n\tstate = not running\n\truns = 3\n\tlast exit code = ${exit}\n}`;

function mac({ jobs = {}, disabled = {}, held, plists = [], fail } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-cleaner-')), asked = [];
  fs.mkdirSync(path.join(home, 'Library', 'LaunchAgents'), { recursive: true });
  for (const l of plists) fs.writeFileSync(path.join(home, 'Library', 'LaunchAgents', `${l}.plist`), '');
  const launchctl = async (a) => {
    asked.push(a[0]);
    if (a[0] === fail) return { code: 1, stdout: '', stderr: 'made up' };
    if (a[0] === 'print-disabled') return { code: 0, stderr: '', stdout: `disabled services = {\n${Object.entries(disabled).map(([l, v]) => `\t"${l}" => ${v}\n`).join('')}}\n` };
    const text = jobs[a[1]] ?? jobs[a[1].replace('gui/501/', '')];
    return text ? { code: 0, stdout: text, stderr: '' } : { code: 113, stdout: '', stderr: 'Could not find service' };
  };
  return { home, asked, look: (o = {}) => diskCleaner({ home, uid: 501, platform: 'darwin', held: () => held, launchctl, ...o }) };
}

test('which cleaner runs, which is off on purpose, and when nothing cleans the disk', async () => {
  for (const [what, m, state, says] of [
    ['none', {}, 'missing', /no cleaner is installed/],
    ['build-sweep', { jobs: { [SWEEP]: ran() } }, 'on', /^build-sweep cleans/],
    ['the full one', { jobs: { [FULL]: ran() } }, 'on', /^disk-prune cleans/],
    ['just loaded', { jobs: { [SWEEP]: 'x = {\n\tstate = xpcproxy\n}' } }, 'on', /hasn't run yet/],
    ['loaded over ssh', { jobs: { [`user/501/${SWEEP}`]: ran() } }, 'on', /^build-sweep/],
    ['its last run failed', { jobs: { [SWEEP]: ran(1) } }, 'failing', /its last run exited 1/],
    ['one fails, one works', { jobs: { [FULL]: ran(1), [SWEEP]: ran() } }, 'on', /^build-sweep/],
    ['listed in the config', { held: [SWEEP] }, 'off', /build-sweep is off on purpose \(launchd_disabled\)/],
    ['listed but still loaded: it runs and does nothing', { held: [SWEEP], jobs: { [SWEEP]: ran() } }, 'off', /build-sweep is off/],
    ['switched off with launchctl but still loaded: it still cleans', { disabled: { [SWEEP]: 'disabled' }, jobs: { [SWEEP]: ran() } }, 'on', /^build-sweep cleans/],
    ['switched off with launchctl', { disabled: { [SWEEP]: 'disabled' }, plists: [SWEEP] }, 'off', /\(launchctl disable\)/],
    ['switched off, in an older macOS', { disabled: { [FULL]: 'true' } }, 'off', /disk-prune is off on purpose/],
    ['the full one is off, and no other was added', { held: [FULL], plists: [FULL] }, 'off', /disk-prune is off/],
    ['off, but the other runs', { held: [FULL], jobs: { [SWEEP]: ran() } }, 'on', /^build-sweep/],
    ['not loaded', { plists: [SWEEP] }, 'unloaded', /build-sweep is installed but not loaded/],
  ]) {
    const it = mac(m), r = await it.look();
    assert.equal(r.state, state, what);
    assert.match(r.text, says, what);
    assert.equal(!!r.problem, ['missing', 'unloaded', 'failing'].includes(state), `${what}: only this is a fault on the page`);
    assert.ok(it.asked.every((a) => a.startsWith('print')), `${what}: it only asks launchd`);
  }
});

test("what can't be read is unknown, never missing", async () => {
  for (const m of [{ fail: 'print' }, { fail: 'print-disabled' }, { held: 'build-sweep' }]) {
    const r = await mac(m).look();
    assert.deepEqual([r.state, r.problem], ['unknown', undefined]);
  }
  assert.equal(await mac().look({ platform: 'linux' }), null);
});

test('the page hears it only when nothing cleans the disk by accident', async () => {
  const says = async (m, more = {}) => record({ fleet: { name: 'Studio' }, freeGb: 200, cleaner: await mac(m).look(), ...more }).problems;
  assert.deepEqual(await says({}), ["nothing cleans this Mac's disk by itself: run housesitter doctor on it"]);
  assert.deepEqual(await says({ held: [SWEEP] }), []);
});

test('doctor says it only on a Mac that checks in', async () => {
  const other = mac(), joined = mac({ plists: [CHECK_IN] });
  assert.equal(await doctorCleaner({ home: other.home, look: other.look }), null);
  const r = await doctorCleaner({ home: joined.home, look: joined.look });
  assert.equal(r.state, 'missing');
  assert.match(r.lines.join('\n'), /^disk: ✗ nothing cleans .*\n  A cleaner deletes files, so whoever looks after this Mac decides. If it's off on purpose, add "bot.ouro.housesitter.build-sweep" .*build-sweep --dry-run/);
  const full = await mac({ plists: [FULL] }).look();
  assert.match(full.fix, /add "bot.ouro.housesitter.disk-prune" to .*launchctl bootstrap gui\/501 .*disk-prune.plist/, 'it names the job that was found');
});

test('a cleaner somebody added, had or removed stays as they left it', async () => {
  const made = (m) => {
    const it = mac(m), did = [], { home } = it;
    const plist = path.join(home, 'Library', 'LaunchAgents', `${SWEEP}.plist`);
    const install = async (j) => { await j.before?.(); fs.writeFileSync(plist, ''); did.push('install'); return { ok: true }; }, uninstall = async () => { fs.rmSync(plist, { force: true }); did.push('uninstall'); return { ok: true }; };
    return { ...it, did, plist, checkIn: (look = it.look) => keepCleaner({ home, job: {}, look, install }), byHand: (o) => sweepByHand({ home, job: {}, install, uninstall, ...o }), leave: () => dropCleaner({ home, uninstall }) };
  };
  const never = made();
  assert.equal((await never.checkIn()).added, true);
  assert.equal(await never.leave(), true);
  assert.equal((await never.checkIn()).added, true, 'a Mac that left and joined again');
  fs.rmSync(never.plist);
  assert.equal((await never.checkIn()).state, 'missing', 'once, whoever took it out');
  assert.equal(await never.leave(), false);
  assert.equal((await never.checkIn()).state, 'missing', 'and leaving does not forget that');

  const removed = made();
  await removed.byHand({ remove: true });
  assert.equal((await removed.checkIn()).state, 'missing');
  await removed.byHand();
  assert.equal(await removed.leave(), false, 'leaving keeps it');
  assert.deepEqual(removed.did, ['uninstall', 'install']);
  assert.deepEqual([(await removed.byHand({ job: { dry: true }, remove: true })).dry_run, removed.did.length], [true, 2]);

  // One from before there were notes: running at a check-in and then taken out, or gone already with only its log left.
  for (const label of [SWEEP, FULL]) {
    const seen = made({ jobs: { [label]: ran() } });
    await seen.checkIn();
    assert.equal((await seen.checkIn(mac().look)).state, 'missing');
    const gone = made();
    fs.mkdirSync(path.join(gone.home, 'Library', 'Logs'));
    fs.writeFileSync(path.join(gone.home, 'Library', 'Logs', `housesitter-${label.split('.').pop()}.launchd.log`), '');
    assert.equal((await gone.checkIn()).state, 'missing');
    assert.deepEqual([...seen.did, ...gone.did], []);
  }

  // A note that can't be written: nothing is added without one, and a removal still removes.
  const full = made();
  fs.writeFileSync(path.join(full.home, '.config'), '');
  assert.ok((await full.checkIn()).failed);
  await assert.rejects(full.byHand({ remove: true }), /build-sweep is removed, but/);
  assert.deepEqual(full.did, ['uninstall']);
});
