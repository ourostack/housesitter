// Whether anything cleans this Mac's disk, asked of a made-up launchd. house-agent.test.mjs runs the real commands.
import './setup.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { record } from '../src/check-in.mjs';
import { CHECK_IN, SWEEP, diskCleaner, doctorCleaner } from '../src/disk-cleaner.mjs';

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
    ['just loaded', { jobs: { [SWEEP]: 'x = {\n\tstate = xpcproxy\n}' } }, 'on', /^build-sweep/],
    ['loaded over ssh', { jobs: { [`user/501/${SWEEP}`]: ran() } }, 'on', /^build-sweep/],
    ['its last run failed', { jobs: { [SWEEP]: ran(1) } }, 'failing', /its last run exited 1/],
    ['one fails, one works', { jobs: { [FULL]: ran(1), [SWEEP]: ran() } }, 'on', /^build-sweep/],
    ['listed in the config', { held: [SWEEP] }, 'off', /build-sweep is off on purpose \(launchd_disabled\)/],
    ['switched off with launchctl', { disabled: { [SWEEP]: 'disabled' }, plists: [SWEEP] }, 'off', /\(launchctl disable\)/],
    ['switched off, in an older macOS', { disabled: { [FULL]: 'true' } }, 'off', /disk-prune is off on purpose/],
    ['the full one is off, and no other was added', { held: [FULL], plists: [FULL] }, 'off', /disk-prune is off/],
    ['off, but the other runs', { held: [FULL], jobs: { [SWEEP]: ran() } }, 'on', /^build-sweep/],
    ['not loaded', { plists: [SWEEP] }, 'unloaded', /build-sweep is installed but not loaded/],
  ]) {
    const it = mac(m), r = await it.look();
    assert.equal(r.state, state, what);
    assert.match(r.text, says, what);
    assert.equal(!!r.problem, ['missing', 'unloaded'].includes(state), `${what}: only this is a fault on the page`);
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
  assert.deepEqual(await says({}, { gone: true }), []);
});

test('doctor says it only on a Mac that checks in', async () => {
  const other = mac(), joined = mac({ plists: [CHECK_IN] });
  assert.equal(await doctorCleaner({ home: other.home, look: other.look }), null);
  const r = await doctorCleaner({ home: joined.home, look: joined.look });
  assert.equal(r.state, 'missing');
  assert.match(r.line, /^disk: ✗ nothing cleans .*If that's on purpose, add .*build-sweep --dry-run/);
});
