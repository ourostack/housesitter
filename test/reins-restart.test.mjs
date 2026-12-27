import './setup.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { pass, parsePid, parseCompressed, parseCpuTime, parseReply } from '../src/reins-restart.mjs';

const H = 3_600_000;
const NOW = Date.parse('2026-12-04T17:40:00Z');

function deps({ pid = 982, mb = 18 * 1024, cpu = [100, 100], state = null, cfg = {}, kicked = [], written = [], update = () => ({ ok: true, state: 'current', version: 'a' }) } = {}) {
  let i = 0;
  return {
    now: () => NOW,
    pid: () => pid,
    compressedMb: () => mb,
    cpuSeconds: () => cpu[Math.min(i++, cpu.length - 1)],
    sleep: async () => {},
    update,
    kickstart: () => { kicked.push(pid); return true; },
    readState: () => state,
    writeState: (o) => written.push(o),
    cfg: () => cfg,
  };
}

test('parsers read launchctl, top and ps output', () => {
  assert.equal(parsePid('{\n\t"LimitLoadToSessionType" = "Aqua";\n\t"PID" = 982;\n};'), 982);
  assert.equal(parsePid('{\n\t"LastExitStatus" = 0;\n};'), null);
  assert.equal(parseCompressed('Processes: 1\nPID    CMPRS\n982    18G\n', 982), 18 * 1024);
  assert.equal(parseCompressed('PID CMPRS\n60853 0B\n', 60853), 0);
  assert.equal(parseCompressed('PID CMPRS\n982 6920M+\n', 982), 6920);
  assert.equal(parseCompressed('PID CMPRS\n983 18G\n', 982), null);
  assert.equal(parseCpuTime('  9:48.15'), 588.15);
  assert.equal(parseCpuTime('2620:34.00'), 157234);
  assert.equal(parseCpuTime('1-00:00:01'), 86401);
});

test('an idle agent past the limit is restarted, and the time is kept', async () => {
  const kicked = []; const written = [];
  const r = await pass({}, deps({ kicked, written }));
  assert.equal(r.action, 'restarted');
  assert.deepEqual(kicked, [982]);
  assert.equal(written.at(-1).restarted_at, r.at);
});

test('a busy agent, a small one, or one restarted recently is left alone', async () => {
  const kicked = [];
  assert.equal((await pass({}, deps({ kicked, cpu: [100, 100.4] }))).action, 'busy');
  assert.equal((await pass({}, deps({ kicked, mb: 7 * 1024 }))).action, 'ok');
  const recent = { at: new Date(NOW - 20 * 60_000).toISOString(), restarted_at: new Date(NOW - 2 * H).toISOString() };
  assert.equal((await pass({}, deps({ kicked, state: recent }))).action, 'held-recent');
  assert.equal((await pass({}, deps({ kicked, cpu: [100, null] }))).action, 'unreadable');
  assert.equal((await pass({}, deps({ kicked, pid: null }))).action, 'not-running');
  assert.deepEqual(kicked, []);
});

test('it is not due within the interval, honours config, and a dry run restarts nothing', async () => {
  const kicked = [];
  assert.equal((await pass({}, deps({ kicked, state: { at: new Date(NOW - 5 * 60_000).toISOString() } }))).action, 'not-due');
  assert.equal((await pass({}, deps({ kicked, cfg: { reins_restart: { enabled: false } } }))).action, 'disabled');
  assert.equal((await pass({}, deps({ kicked, cfg: { reins_restart: { compressed_gb: 20 } } }))).action, 'ok');
  const old = { at: new Date(NOW - 5 * 60_000).toISOString(), restarted_at: new Date(NOW - 7 * H).toISOString() };
  assert.equal((await pass({ dry_run: true }, deps({ kicked, state: old }))).action, 'would-restart');
  assert.deepEqual(kicked, []);
});

test('the agent is kept on its newest release: hourly, and on every pass while a session keeps it busy', async () => {
  const written = [];
  const said = [];
  let calls = 0;
  const reply = (r) => () => { calls++; return r; };
  const at = (min) => new Date(NOW - min * 60_000).toISOString();
  const state = (min, s = 'current') => ({ at: at(20), update: { at: at(min), state: s } });
  const r = await pass({}, deps({ written, state: state(61), update: reply({ ok: true, state: 'installed', version: 'new', from: 'old' }) }), (l) => said.push(l));
  assert.equal(r.action, 'updated');
  assert.equal(written.at(-1).update.version, 'new');
  assert.match(said[0], /is now new \(it was old\)/);
  assert.equal((await pass({}, deps({ mb: 1, state: state(59), update: reply({}) }))).action, 'ok');
  assert.equal(calls, 1, 'not looked at again within the hour');
  assert.equal((await pass({}, deps({ mb: 1, state: state(20, 'busy'), update: reply({ ok: true, state: 'busy' }) }))).update.state, 'busy');
  await pass({ dry_run: true }, deps({ state: state(61), update: reply({}) }));
  assert.equal(calls, 2, 'a dry run asks for nothing');
  assert.equal((await pass({}, deps({ pid: null, state: state(61), update: reply({ ok: true, state: 'installed', version: 'new' }) }))).action, 'updated', 'an agent that is not running may need the update to run again');
  assert.equal((await pass({}, deps({ pid: null, state: state(61), update: reply({ ok: true, state: 'not-installed' }) }))).action, 'not-running');
});

test('an update that fails is said, and the memory rule still runs', async () => {
  const said = [];
  const r = await pass({}, deps({ update: () => ({ ok: false, state: 'rolled-back', why: 'the new build did not answer' }) }), (l) => said.push(l));
  assert.equal(r.action, 'restarted');
  assert.match(said[0], /rolled-back: the new build did not answer/);
  assert.equal((await pass({}, deps({ mb: 1, update: () => null }))).update.state, 'no-reply');
  assert.deepEqual(parseReply('note\n{"ok":true,"state":"busy"}\n'), { ok: true, state: 'busy' });
  assert.equal(parseReply('hackamore: no'), null);
});
