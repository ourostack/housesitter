// The buddy guard: every Mac watches itself and the others, against pretend Macs. The probe's own shell is run for real in a
// temporary folder, for everything except ending an app.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { G, judgeMemory, parseReading, renderGuard, tick } from '../src/guard.mjs';

const PROBE = fileURLToPath(new URL('../src/guard-probe.sh', import.meta.url));
const T0 = 1_797_900_000;
const BUDDIES = [{ host: 'mini', agent: 'ouroboros' }, { host: 'studio', agent: 'slugger' }];
const OK = { app_installed: 1, raw_mb: 100, pressure: 1, pageouts: 5000, copilot_mb: 12000, webview_mb: 1400, webview_ended_at: 0, shed_at: 0, jobs_failing: '', top: 'x', update: '' };

// Pretend Macs. `down`: it does not answer. `frozen`: its guard stopped writing its beat.
function world(me = 'studio', buddies = BUDDIES) {
  const w = { now: T0 * 1000, macs: Object.fromEntries(buddies.map((b) => [b.host, { ...OK }])), ran: [], mem: {}, log: [] };
  w.probe = async (host, self, [verb, ...rest]) => {
    const m = w.macs[host];
    if (m.down) return '';
    const at = w.now / 1000;
    if (verb === 'read') {
      const { down, frozen, kickWorks, cut, ...r } = m;
      const text = Object.entries({ at, guard_beat: frozen ?? at - 5, jobs_at: at - 60, ...r }).map(([k, v]) => `${k}=${v}`).join('\n');
      return cut ? text : `${text}\nend\n`;
    }
    w.ran.push([host, verb, ...rest]);
    if (verb === 'kick') { if (m.kickWorks) delete m.frozen; return 'done: restarted the guard'; }
    return m.answer || `done: ended ${verb === 'shed' ? 'the GitHub Copilot app' : 'webview 7'}`;
  };
  w.tick = async (n = 1) => {
    const said = [];
    let seen;
    for (let i = 0; i < n; i++) { const r = await tick({ me, buddies, mem: w.mem, deps: { probe: w.probe, now: () => w.now }, log: (l) => w.log.push(l) }); said.push(...r.say.map((s) => s.text)); seen = r.seen; w.now += G.tickMs; }
    return { said, seen };
  };
  return w;
}

test('memory: free memory alone never closes the app; pressure, lasting pageouts or 24 GB do, from outside', () => {
  const act = (r, rising = 0, o = {}) => judgeMemory({ ...OK, at: T0, ...r }, rising, o).act;
  assert.equal(act({ raw_mb: 117 }), null, '2026-12-22 00:18Z: file cache, not trouble');
  assert.equal(act({}, 1), null);
  assert.equal(act({}, 3), 'shed');
  assert.equal(act({ copilot_mb: 24576 }), null);
  assert.equal(act({ copilot_mb: 24577 }), 'shed');
  assert.equal(act({ pressure: 2 }), 'shed');
  assert.deepEqual([act({ copilot_mb: 25000 }, 3, { self: true }), act({ pressure: 2 }, 0, { self: true })], [null, 'shed'], 'its own guard goes by pressure alone');
  assert.equal(act({ pressure: 2, webview_mb: 5000 }), 'webview');
  assert.equal(act({ pressure: 2, webview_mb: 5000, webview_ended_at: T0 - 60 }), 'shed', 'ending the webview did not help');
  for (const r of [{ pressure: 2, copilot_mb: 3000 }, { pressure: 2, webview_mb: 9000, copilot_mb: 20000 }]) {
    const v = judgeMemory({ ...OK, at: T0, ...r }, 0, { watchOnly: r.copilot_mb > 4096 });
    assert.deepEqual([v.act, v.alert], [null, true]);
  }
});

test('a reading that is cut short, or a Mac that does not answer, is never acted on', async () => {
  assert.equal(parseReading('at=1\nraw_mb=2'), null);
  const w = world();
  Object.assign(w.macs.mini, { pressure: 4, cut: true });
  assert.equal((await w.tick(3)).said.length, 0);
  w.macs.mini.cut = false; w.macs.mini.down = true;
  await w.tick(3);
  assert.deepEqual(w.ran, []);
});

test('each act names the reading it came from and who did it; another guard having done it first is not told twice', async () => {
  const w = world();
  w.macs.mini.pressure = 2;
  const { said } = await w.tick();
  assert.deepEqual(w.ran, [['mini', 'shed', String(T0), 'studio']]);
  assert.match(said[0], /^mini: memory pressure is 2\. I ended the GitHub Copilot app/);
  const second = world();
  Object.assign(second.macs.mini, { pressure: 2, answer: 'none: already done 4 s ago by mini' });
  assert.deepEqual((await second.tick()).said, []);
});

test('pressure that is not the app\'s doing is told once, not every tick', async () => {
  const w = world();
  Object.assign(w.macs.mini, { pressure: 2, copilot_mb: 900 });
  const { said } = await w.tick(200);
  assert.equal(said.length, 1);
  assert.match(said[0], /uses only 900 MB, so I did not close it/);
  assert.deepEqual(w.ran, []);
});

test('drill, one way: a Mac that goes away is told within minutes, and so is its return; one that sleeps is not news', async () => {
  const w = world('mini');
  await w.tick();
  w.macs.studio.down = true;
  const { said } = await w.tick(17);
  assert.deepEqual(said, ['studio: has not answered for 3 min.']);
  assert.equal((await w.tick(100)).said.length, 0);
  delete w.macs.studio.down;
  assert.deepEqual((await w.tick()).said, ['studio: it answers again.']);
  const s = world('mini', [BUDDIES[0], { host: 'studio', agent: 'x', sleeps: true }]);
  s.macs.studio.down = true;
  assert.equal((await s.tick(60)).said.length, 0);
});

test('drill, the other way: a wedged guard is restarted from outside; one that stays stopped is given up on after two tries', async () => {
  const w = world();
  Object.assign(w.macs.mini, { frozen: T0, kickWorks: true });
  const { said } = await w.tick(14);
  assert.deepEqual(w.ran, [['mini', 'kick']]);
  assert.match(said[0], /its guard stopped 2 min ago\. I restarted it \(try 1 of 2\)/);
  assert.match(said[1], /its guard is running again/);
  const dead = world();
  dead.macs.mini.frozen = T0;
  const r = await dead.tick(120);
  assert.equal(dead.ran.length, 2);
  assert.match(r.said.at(-1), /2 restarts did not help, so I have stopped trying/);
  // The app is still guarded while its own guard is down.
  dead.macs.mini.pressure = 2;
  await dead.tick();
  assert.equal(dead.ran.at(-1)[1], 'shed');
});

test('failing jobs and each new stage of a macOS update are told once', async () => {
  const w = world();
  w.macs.mini.jobs_failing = 'bot.ouro.housesitter.heartbeat';
  w.macs.mini.update = 'macOS 27.3.1-26C91 is downloading';
  assert.equal((await w.tick(5)).said.length, 2);
  w.macs.mini.jobs_failing = ''; w.macs.mini.update = 'macOS 27.3.1-26C91 is staged';
  const { said } = await w.tick(5);
  assert.equal(said.length, 2);
  assert.ok(said.some((s) => /is staged\. When it installs/.test(s)) && said.some((s) => /healthy again/.test(s)));
});

test('the probe: one act for one spike, whoever asks; an old reading or a taken lock is refused', { skip: process.platform !== 'darwin' && 'macOS shell tools' }, () => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-guard-'));
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-guard-bin-'));
  fs.writeFileSync(path.join(bin, 'pkill'), `#!/bin/bash\necho "$@" >> "${bin}/killed"\n`, { mode: 0o755 }); // the only thing here that ends an app
  const run = (...args) => spawnSync('/bin/bash', [PROBE, ...args], { encoding: 'utf8', env: { ...process.env, GUARD_STATE: state, PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin` } }).stdout.trim();
  const now = () => Math.floor(Date.now() / 1000);
  assert.match(run('shed', String(now() - 60), 'a'), /^none: that reading is 6\d s old/);
  assert.match(run('shed', '', 'a'), /^none: no reading/);
  assert.ok(!fs.existsSync(path.join(bin, 'killed')));
  assert.match(run('shed', String(now()), 'a'), /^done: ended the GitHub Copilot app/);
  const killed = fs.readFileSync(path.join(bin, 'killed'), 'utf8');
  assert.match(run('shed', String(now()), 'b'), /^none: already done \d+ s ago by a/);
  assert.equal(fs.readFileSync(path.join(bin, 'killed'), 'utf8'), killed);
  fs.mkdirSync(path.join(state, 'guard-act.lock'));
  assert.match(run('webview', String(now()), 'b'), /another guard is acting/);
  const r = parseReading(run('read'));
  assert.ok(r && r.shed_at > 0 && r.raw_mb > 0, 'a real reading of this Mac parses');
});

test('what the guard sees, in words, with where its log is', () => {
  const g = { at: new Date(T0 * 1000).toISOString(), me: 'studio', seen: { mini: { seen: true }, studio: { seen: false, unseen: 'has not answered for 3 min' } } };
  const text = renderGuard(g, { now: T0 * 1000 + 5000, buddies: BUDDIES });
  assert.match(text, /guard on studio: running.*\n  ✓ mini: fine\n  \? studio: has not answered for 3 min\n  log: .*Library\/Logs\/housesitter-guard\.log/);
  assert.match(renderGuard(g, { now: T0 * 1000 + 600000, buddies: BUDDIES }), /STOPPED/);
});
