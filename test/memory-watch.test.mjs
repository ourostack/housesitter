import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import net from 'node:net';
import { largestResidents, memoryPass, parseMemoryPressure, parseProcesses } from '../src/memory-watch.mjs';

const APP = {
  name: 'Messages',
  pid: 42,
  bundle: '/Applications/Messages.app',
  executable: '/Applications/Messages.app/Contents/MacOS/Messages',
};
const PROC = { pid: 42, started: 'Mon Dec 28 04:26:00 2026', state: 'T', rssKb: 1024, command: `${APP.executable} --private-argument` };
const snapshot = (patch = {}) => ({
  pressure: async () => ({ freePercent: 5, short: true }),
  apps: async () => [APP],
  processes: async () => [PROC],
  probe: async () => 'unresponsive',
  record: async () => {},
  signal: async () => true,
  ...patch,
});

test('memory readings require a valid free-memory percentage; process parsing keeps command identity intact', () => {
  assert.deepEqual(parseMemoryPressure('System-wide memory free percentage: 10%'), { freePercent: 10, short: true });
  assert.equal(parseMemoryPressure('System-wide memory free percentage: 11%').short, false);
  assert.equal(parseMemoryPressure('no reading'), null);
  assert.equal(parseMemoryPressure('System-wide memory free percentage: 1%', 1), null);
  assert.deepEqual(largestResidents([{ pid: 5, rssKb: 512000, command: '/System/Library/WindowServer --private-token=value' }]), [
    { process: 'WindowServer', resident_mb: 500 },
  ]);
  assert.deepEqual(parseProcesses(' 42 T 1024 Mon Dec 28 04:26:00 2026 /Applications/Messages.app/Contents/MacOS/Messages --private-argument'), [
    { pid: 42, state: 'T', rssKb: 1024, started: 'Mon Dec 28 04:26:00 2026', command: '/Applications/Messages.app/Contents/MacOS/Messages --private-argument' },
  ]);
});

test('a stopped stand-in answers again after its second failed check, within two minutes', async (t) => {
  const child = spawn(process.execPath, ['-e', "const s=require('net').createServer(c=>c.end('ok'));s.listen(0,'127.0.0.1',()=>console.log(s.address().port))"], { stdio: ['ignore', 'pipe', 'ignore'] });
  t.after(() => { try { process.kill(child.pid, 'SIGCONT'); process.kill(child.pid, 'SIGTERM'); } catch {} });
  const port = await new Promise((resolve, reject) => {
    child.stdout.once('data', (data) => resolve(Number(String(data).trim())));
    child.once('error', reject);
    setTimeout(() => reject(new Error('stand-in did not start')), 3000).unref();
  });
  assert.ok(Number.isInteger(port) && port > 0, `stand-in port ${port}`);
  const ping = () => new Promise((resolve) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    const timer = setTimeout(() => { socket.destroy(); resolve(false); }, 200);
    socket.once('data', () => { clearTimeout(timer); socket.destroy(); resolve(true); });
    socket.once('error', () => { clearTimeout(timer); resolve(false); });
  });
  const processes = async () => {
    const out = execFileSync('/bin/ps', ['-p', String(child.pid), '-o', 'pid=,state=,rss=,lstart=,command='], { encoding: 'utf8' });
    return parseProcesses(out);
  };
  const app = { name: 'Messages', pid: child.pid, bundle: '/stand-in/Messages.app', executable: process.execPath };
  const order = [];
  const deps = snapshot({
    apps: async () => [app],
    processes,
    probe: async () => (await ping() ? 'ok' : 'unresponsive'),
    record: async ({ kind }) => { order.push(kind); },
    signal: async (pid) => { order.push('signal'); process.kill(pid, 'SIGCONT'); return true; },
  });
  assert.equal(await ping(), true);
  process.kill(child.pid, 'SIGSTOP');
  let first = await memoryPass({}, deps, 1000);
  assert.equal(first.signals.length, 0, 'one failed check is not enough');
  const second = await memoryPass(first.state, deps, 31000);
  assert.equal(second.signals.length, 1);
  assert.equal(second.signals[0].app, 'Messages');
  assert.deepEqual(order, ['memory-sigcont-attempt', 'signal', 'memory-sigcont-sent']);
  assert.equal(await ping(), true, 'the stopped app answers after SIGCONT');
});

test('each app is checked independently; a healthy front app does not protect stopped Messages', async () => {
  const blue = { ...APP, name: 'BlueBubbles', pid: 43, executable: '/Applications/BlueBubbles.app/Contents/MacOS/BlueBubbles' };
  const other = { ...APP, name: 'OtherApp', pid: 44, executable: '/Applications/OtherApp.app/Contents/MacOS/OtherApp' };
  const messages = { ...APP, pid: 42 };
  const procs = [
    { ...PROC, state: 'T' },
    { ...PROC, pid: 43, state: 'S', command: `${blue.executable} --private-argument` },
    { ...PROC, pid: 44, state: 'T', command: `${other.executable} --private-argument` },
  ];
  const sent = [], probed = [];
  const deps = snapshot({
    apps: async () => [messages, blue, other],
    processes: async () => procs,
    probe: async (name) => { probed.push(name); return name === 'Messages' || name === 'OtherApp' ? 'unresponsive' : 'ok'; },
    signal: async (pid) => { sent.push(pid); return true; },
  });
  const first = await memoryPass({}, deps, 1000);
  const second = await memoryPass(first.state, deps, 31000);
  assert.deepEqual(sent, [42]);
  assert.deepEqual(probed, ['BlueBubbles', 'Messages', 'BlueBubbles', 'Messages']);
  assert.deepEqual(second.signals.map((s) => s.app), ['Messages']);
});

test('a deliberate stop while memory is fine stays stopped', async () => {
  const deps = snapshot({ pressure: async () => ({ freePercent: 40, short: false }) });
  const first = await memoryPass({}, deps, 1000);
  const second = await memoryPass(first.state, deps, 31000);
  assert.deepEqual(second.signals, []);
});

test('traced, changed, or unavailable processes are never resumed', async () => {
  for (const patch of [
    { processes: async () => [{ ...PROC, state: 'TX' }] },
    (() => {
      let reads = 0;
      return { processes: async () => [{ ...PROC, started: ++reads < 3 ? PROC.started : 'different process' }] };
    })(),
    { probe: async () => 'unavailable' },
  ]) {
    const deps = snapshot(patch);
    const first = await memoryPass({}, deps, 1000);
    const second = await memoryPass(first.state, deps, 31000);
    assert.deepEqual(second.signals, []);
  }
});

test('a failed signal is retried after one heartbeat, not held behind the success cooldown', async () => {
  let sends = 0;
  const deps = snapshot({ signal: async () => ++sends > 1 });
  const first = await memoryPass({}, deps, 1000);
  const second = await memoryPass(first.state, deps, 31000);
  assert.deepEqual(second.failedSignals, ['Messages']);
  const third = await memoryPass(second.state, deps, 61000);
  assert.equal(third.signals.length, 1);
  assert.equal(sends, 2);
});
