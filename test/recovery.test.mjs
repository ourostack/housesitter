// The recovery jobs: the retired health-watch job is unloaded and removed, and --status points at Shepherd's watch.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AGENTS, agentPath, installAgent, recoveryLine, renderRecovery, retireAgents, RETIRED } from '../src/recovery.mjs';

test('the retired health-watch job is unloaded and its plist removed; nothing else is touched', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-retire-'));
  const label = RETIRED[0];
  fs.mkdirSync(path.dirname(agentPath(label, home)), { recursive: true });
  fs.writeFileSync(agentPath(label, home), '<plist/>');
  const calls = [];
  const out = await retireAgents({ home, uid: 501, launchctl: async (a) => { calls.push(a.join(' ')); return { code: 0, stderr: '' }; } });
  assert.deepEqual(out.map((r) => [r.label, r.ok]), [[label, true]]);
  assert.deepEqual(calls, [`bootout gui/501/${label}`]);
  assert.equal(fs.existsSync(agentPath(label, home)), false);
  assert.deepEqual(await retireAgents({ home, launchctl: async () => ({ code: 0, stderr: '' }) }), [], 'a machine without it has nothing to retire');
  assert.equal(AGENTS.health, undefined, 'the installable agents no longer include it');
  fs.rmSync(home, { recursive: true, force: true });
});

test('--status says the six-hour watch is Shepherd\'s and where to see it', () => {
  const text = renderRecovery({ beat_at: null, incidents: [] });
  assert.match(text, /health watch: Shepherd's; `shepherd watch --status`/);
});

test('installAgent leaves a label in launchd_disabled alone', async () => {
  const calls = [];
  const r = await installAgent({ label: 'x.held', program: ['n'], env: {}, every: 60, logName: 'x.log', home: fs.mkdtempSync(path.join(os.tmpdir(), 'hs-held-')), launchctl: async (a) => { calls.push(a); return { code: 0, stderr: '' }; }, held: ['x.held'] });
  assert.equal(r.held, true); assert.equal(calls.length, 0); assert.equal(fs.existsSync(r.plist), false);
});

test('recoveryLine tells the truth about a held label instead of claiming it was loaded', () => {
  // The bug: a held label (installAgent returned { held: true }) was rendered as
  // "installed ... and loaded it", so --install-recovery looked like it brought
  // heartbeat back when it had correctly skipped it.
  const held = recoveryLine({ held: true, ok: true, label: 'bot.ouro.housesitter.heartbeat', plist: '/p/heartbeat.plist' });
  assert.match(held, /held off/);
  assert.match(held, /launchd_disabled/);
  assert.doesNotMatch(held, /loaded it/);
  // A real install still reads as before.
  assert.equal(recoveryLine({ ok: true, label: 'x.y', plist: '/p/x.plist' }), 'installed /p/x.plist and loaded it (x.y)');
  // dry-run and failure unchanged; held is checked before dry_run (a held label has no dry_run flag).
  assert.equal(recoveryLine({ dry_run: true, plist: '/p/x.plist' }), 'would write /p/x.plist and load it');
  assert.match(recoveryLine({ ok: false, label: 'x.y', error: 'boom' }), /✗ x\.y:.*boom/);
  assert.equal(recoveryLine({ plist: '/p/x.plist' }, { uninstall: true }), 'removed /p/x.plist');
});
