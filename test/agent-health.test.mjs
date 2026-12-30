// Do Housesitter's own launchd jobs run? Judged from launchd's record alone, with a fake launchctl and a temp home.
import './setup.mjs';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
const source = process.env.AGENT_HEALTH_PACKAGE
  ? pathToFileURL(path.join(process.env.AGENT_HEALTH_PACKAGE, 'src', 'agent-health.mjs'))
  : new URL('../src/agent-health.mjs', import.meta.url);
const { checkAgents, EVERY_MS, FLEET_LIMIT_MS, judgeAgent, parseAgent, pass, renderAgents } = await import(source);
const { agentPlist } = await import(new URL('recovery.mjs', source));

const print = ({ state = 'not running', runs = 3, exit = '0', pid = null }) => `gui/501/x = {\n\tstate = ${state}\n\truns = ${runs}\n${pid ? `\tpid = ${pid}\n` : ''}${exit == null ? '\tlast terminating signal = Killed: 9\n' : `\tlast exit code = ${exit}\n`}\tspawn = {\n\t\tstate = running\n\t}\n}`;
const judge = (p, more = {}) => judgeAgent({ label: 'x', a: parseAgent(print(p)), ...more });

const observer = `
  import childProcess from 'node:child_process';
  import fs from 'node:fs';
  import path from 'node:path';
  import { once } from 'node:events';
  import { pass } from ${JSON.stringify(source.href)};
  const pause = async (stage) => {
    const next = once(process, 'message');
    process.send(stage);
    if ((await next)[0] === 'exit') process.exit(0);
  };
  process.once('message', async ({ state, now, bad, ok = true, noBirth, noSignal, noFlock, stopBeforeWrite }) => {
    try {
      if (noBirth) {
        const read = fs.readFileSync, run = childProcess.spawnSync;
        fs.readFileSync = (file, ...args) => {
          if (file === '/proc/sys/kernel/random/boot_id') throw Object.assign(new Error('unavailable'), { code: 'EACCES' });
          return read(file, ...args);
        };
        childProcess.spawnSync = (cmd, ...args) => cmd === '/usr/bin/xcode-select' ? { status: 1 } : run(cmd, ...args);
      }
      if (noFlock) {
        const exists = fs.existsSync, run = childProcess.spawnSync;
        fs.existsSync = (file) => file !== '/usr/bin/flock' && exists(file);
        childProcess.spawnSync = (cmd, ...args) => cmd === '/usr/bin/flock'
          ? { error: Object.assign(new Error('missing flock'), { code: 'ENOENT' }) } : run(cmd, ...args);
      }
      if (noSignal) process.kill = () => { throw Object.assign(new Error('permission'), { code: 'EPERM' }); };
      if (stopBeforeWrite) {
        const open = fs.openSync;
        fs.openSync = (file, ...args) => {
          const fd = open(file, ...args);
          if (path.basename(file).startsWith('owner-')) process.exit(0);
          return fd;
        };
      }
      const result = await pass({
        state, now, host: 'test-host',
        check: async () => {
          if (stopBeforeWrite) throw new Error('published before the interruption');
          await pause('checking');
          return [{ label: 'test-job', state: bad ? 'failing' : 'ok', why: bad ? 'not loaded' : 'running' }];
        },
        tell: async (text) => {
          fs.appendFileSync(path.join(state, 'notices.jsonl'), JSON.stringify(text) + '\\n');
          await pause('telling');
          return { ok };
        },
      });
      process.send(result === null ? 'skipped' : 'done');
    } catch (e) {
      process.send({ error: e.stack });
      process.exitCode = 1;
    } finally { process.disconnect(); }
  });
  process.send('ready');
`;

async function observe(t) {
  const child = spawn(process.execPath, ['--input-type=module', '--eval', observer], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  const exited = once(child, 'exit');
  let stderr = '';
  child.stderr.on('data', (b) => { stderr += b; });
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); await exited; });
  assert.equal((await once(child, 'message'))[0], 'ready');
  return {
    child, exited,
    async advance(command) {
      const next = once(child, 'message');
      child.send(command);
      const [stage] = await next;
      assert.equal(typeof stage, 'string', JSON.stringify(stage));
      return stage;
    },
    async finished() { assert.deepEqual(await exited, [0, null], stderr); },
  };
}

async function simultaneous(t, args) {
  const workers = await Promise.all(Array.from({ length: 3 }, () => observe(t)));
  const started = await Promise.all(workers.map((w) => w.advance(args)));
  const checked = await Promise.all(workers.map((w, i) => started[i] === 'checking' ? w.advance('checked') : started[i]));
  const finished = await Promise.all(workers.map((w, i) => checked[i] === 'telling' ? w.advance('told') : checked[i]));
  await Promise.all(workers.map((w) => w.finished()));
  return { started, checked, finished };
}

function staleFixture(t, { noTools = false } = {}) {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-reused-'));
  t.after(() => fs.rmSync(state, { recursive: true, force: true }));
  const lock = path.join(state, 'agents.lock');
  const marker = path.join(lock, 'owner-123-00000000-0000-0000-0000-000000000001');
  const tools = path.join(state, 'developer-tools'), python = path.join(tools, 'usr', 'bin', 'python3');
  const exists = fs.existsSync;
  t.mock.method(fs, 'existsSync', (file) => file !== '/usr/bin/flock' && (file === python || exists(file)));
  const boot = '00000000-0000-0000-0000-000000000003';
  const born = BigInt(Date.parse('2026-01-01T00:00:00Z') / 1000);
  let observed = 1, uncertain = false, threads = 4;
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (file === '/proc/sys/kernel/random/boot_id') return boot;
    if (file === '/proc/123/stat') {
      if (uncertain) throw Object.assign(new Error('unavailable'), { code: 'EACCES' });
      return `123 (test program with spaces) S ${Array(16).fill('0').join(' ')} ${threads} 0 ${100 + observed}`;
    }
    return read(file, ...args);
  });
  t.mock.method(childProcess, 'spawnSync', (_cmd, args) => {
    if (_cmd === '/usr/bin/xcode-select') return noTools ? { status: 1 } : { status: 0, stdout: `${tools}\n` };
    if (uncertain) return { error: Object.assign(new Error('unavailable'), { code: 'EACCES' }), status: null, stdout: '' };
    const pid = Number(args.at(-1));
    if (_cmd === '/usr/bin/osascript') {
      const record = Buffer.alloc(232);
      record.writeUInt32LE(pid, 12);
      record.writeBigUInt64LE(born, 120);
      record.writeBigUInt64LE(BigInt(100 + (pid === 123 ? observed : 0)), 128);
      record.writeInt32LE(pid === 123 ? threads : 4, 220);
      return { status: 0, stdout: record.toString('base64') };
    }
    return { status: 0, stdout: `${pid} ${born} ${100 + (pid === 123 ? observed : 0)}\n` };
  });
  // Windows cannot replace an occupied directory; these deterministic cases model POSIX admission.
  if (process.platform === 'win32') {
    const rename = fs.renameSync;
    t.mock.method(fs, 'renameSync', (from, to) => {
      if (to === lock && fs.existsSync(to) && fs.readdirSync(to).length) throw Object.assign(new Error('occupied'), { code: 'EEXIST' });
      return rename(from, to);
    });
  }
  const put = (identity = process.platform === 'linux' ? `linux:${boot}:100` : `darwin:${born}:100`) => {
    fs.mkdirSync(lock);
    fs.writeFileSync(marker, identity);
    fs.utimesSync(marker, new Date('2026-01-01T00:00:00Z'), new Date('2026-01-01T00:00:00Z'));
  };
  return { state, lock, marker, put, observe: (value) => { observed = value; }, unknown: () => { uncertain = true; }, threads: (value) => { threads = value; } };
}

test('a reused live process number cannot silence the next due failure notice', async (t) => {
  const f = staleFixture(t), told = [];
  const options = { state: f.state, now: Date.parse('2026-12-21T12:00:00Z'), host: 'test-host',
    check: async () => [{ label: 'test-job', state: 'failing', why: 'not loaded' }],
    tell: async (text) => { told.push(text); return { ok: true }; } };
  await pass(options);
  f.put();
  t.mock.method(process, 'kill', (pid, signal) => { assert.equal(pid, 123); assert.equal(signal, 0); });
  assert.ok(await pass({ ...options, now: options.now + EVERY_MS }));
  assert.equal(told.length, 1, 'the first due check after the crash reports the already observed failure');
  assert.match(told[0], /test-job: not loaded/);
  assert.equal(fs.existsSync(f.lock), false);
});

test('a genuine live owner or uncertain liveness keeps admission, regardless of lock age', async (t) => {
  for (const observation of ['same birth', 'unavailable', 'empty output', 'failed probe', 'permission', 'legacy marker']) {
    await t.test(observation, async (t) => {
      const f = staleFixture(t); f.put(observation === 'legacy marker' ? '' : undefined);
      if (observation === 'same birth') f.observe(0);
      if (['unavailable', 'empty output', 'failed probe', 'permission'].includes(observation)) f.unknown();
      t.mock.method(process, 'kill', () => {
        if (observation === 'permission') throw Object.assign(new Error('permission'), { code: 'EPERM' });
      });
      if (observation === 'empty output' || observation === 'failed probe') t.mock.method(childProcess, 'spawnSync', () => ({ status: observation === 'failed probe' ? 1 : 0, stdout: '' }));
      assert.equal(await pass({ state: f.state, check: async () => { assert.fail('another owner must exclude the check'); } }), null);
      assert.equal(fs.existsSync(f.marker), true);
    });
  }
});

test('incomplete evidence never displaces an empty marker, and matching births always win', async (t) => {
  for (const observation of ['unavailable', 'zero threads', 'permission', 'same birth', 'three threads']) {
    await t.test(observation, async (t) => {
      const f = staleFixture(t);
      f.put(observation === 'same birth' ? undefined : '');
      f.threads(observation === 'zero threads' ? 0 : observation === 'three threads' ? 3 : 1);
      if (observation === 'same birth') f.observe(0);
      if (observation === 'unavailable' || observation === 'permission') f.unknown();
      t.mock.method(process, 'kill', () => {
        if (['permission', 'same birth'].includes(observation)) throw Object.assign(new Error('permission'), { code: 'EPERM' });
      });
      assert.equal(await pass({ state: f.state, check: async () => assert.fail('owner must keep the lock') }), null);
      assert.equal(fs.existsSync(f.marker), true);
    });
  }
});

test('an empty marker cannot belong to a two-thread process', { skip: process.platform === 'win32' && 'requires a POSIX thread count' }, async (t) => {
  const f = staleFixture(t), told = [];
  const options = { state: f.state, now: Date.parse('2026-12-21T12:00:00Z'),
    check: async () => [{ label: 'test-job', state: 'failing', why: 'not loaded' }],
    tell: async (text) => { told.push(text); return { ok: true }; } };
  await pass(options);
  f.put('');
  f.threads(2);
  t.mock.method(process, 'kill', () => {});
  await pass({ ...options, now: options.now + EVERY_MS });
  assert.equal(told.length, 1);
});

test('wall-clock changes cannot evict the same live owner', async (t) => {
  const f = staleFixture(t); f.put(); f.observe(0);
  t.mock.method(process, 'kill', () => {});
  // The wall clock used to stamp the marker may have moved backwards after its owner started.
  fs.utimesSync(f.marker, new Date('2025-01-01T00:00:00Z'), new Date('2025-01-01T00:00:00Z'));
  if (process.platform === 'linux') {
    // Linux ps lstart may move forwards with a clock adjustment; kernel start ticks do not.
    t.mock.method(childProcess, 'spawnSync', () => ({ status: 0, stdout: 'Thu Jan  1 00:00:05 2026\n' }));
  }
  assert.equal(await pass({ state: f.state, check: async () => { assert.fail('the same owner still excludes peers'); } }), null);
  assert.equal(fs.existsSync(f.marker), true);
});

test('missing developer tools cannot start the system Python installer or evict an uncertain owner', async (t) => {
  const f = staleFixture(t);
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
  t.after(() => Object.defineProperty(process, 'platform', platform));
  f.put();
  t.mock.method(process, 'kill', () => {});
  let interpreterCalls = 0;
  t.mock.method(childProcess, 'spawnSync', (cmd) => {
    if (cmd === '/usr/bin/xcode-select' || cmd === '/usr/bin/osascript') return { status: 1, stdout: '' };
    interpreterCalls++;
    throw new Error('must not start the developer tools installer');
  });
  assert.equal(await pass({ state: f.state, check: async () => { assert.fail('unknown ownership must exclude'); } }), null);
  assert.equal(interpreterCalls, 0);
  assert.equal(fs.existsSync(f.marker), true);
});

test('a Mac without developer tools can still compare a recorded birth for a multi-threaded process', async (t) => {
  const f = staleFixture(t, { noTools: true });
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
  t.after(() => Object.defineProperty(process, 'platform', platform));
  t.mock.method(process, 'kill', () => { throw Object.assign(new Error('permission'), { code: 'EPERM' }); });
  const told = [];
  const args = { state: f.state, now: Date.parse('2026-12-21T12:00:00Z'),
    check: async () => [{ label: 'test-job', state: 'failing', why: 'not loaded' }],
    tell: async (text) => { told.push(text); return { ok: true }; } };
  await pass(args);
  args.now += EVERY_MS;
  f.put(); f.observe(0);
  assert.equal(await pass(args), null);
  f.observe(1);
  // Only a native Mac can exercise concurrent O_EXLOCK opens.
  const due = () => platform.value === 'darwin' ? Promise.all([pass(args), pass(args), pass(args)]) : pass(args);
  await due();
  args.now += EVERY_MS;
  args.check = async () => [];
  await due();
  assert.deepEqual(told.map((s) => /healthy again/.test(s)), [false, true]);
});

test('invalid owner records and unexpected liveness errors stay explicit without removing the owner', async (t) => {
  for (const kind of ['name', 'identity', 'liveness']) await t.test(kind, async (t) => {
    const f = staleFixture(t); f.put(kind === 'identity' ? 'invalid identity' : undefined);
    const marker = kind === 'name' ? path.join(f.lock, 'unexpected-owner') : f.marker;
    if (kind === 'name') fs.renameSync(f.marker, marker);
    t.mock.method(process, 'kill', () => { throw Object.assign(new Error('unexpected liveness error'), { code: 'EIO' }); });
    await assert.rejects(pass({ state: f.state, check: async () => { assert.fail('invalid evidence must not admit'); } }), /Unrecognized agent-health lock|unexpected liveness error/);
    assert.equal(fs.existsSync(marker), true);
  });
});

test('a stale-owner retirement cannot remove the racing successor or admit a second checker', async (t) => {
  const f = staleFixture(t); f.put();
  const successor = path.join(f.lock, 'owner-124-00000000-0000-0000-0000-000000000002');
  t.mock.method(process, 'kill', () => {});
  const unlink = fs.unlinkSync;
  t.mock.method(fs, 'unlinkSync', (file) => {
    unlink(file);
    if (file === f.marker) fs.writeFileSync(successor, '');
  });
  assert.equal(await pass({ state: f.state, check: async () => { assert.fail('the successor owns admission'); } }), null);
  assert.deepEqual(fs.readdirSync(f.lock), [path.basename(successor)]);
});

test('three checks reclaim a crashed owner whose number is reused by a real stand-in, and send once', { timeout: 15000, skip: process.platform === 'win32' && 'requires real POSIX ps and directory admission; covered on hosted Mac and Linux' }, async (t) => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-reused-native-'));
  t.after(() => fs.rmSync(state, { recursive: true, force: true }));
  const now = Date.parse('2026-12-21T12:00:00Z');
  await simultaneous(t, { state, now, bad: true });
  const crashed = await observe(t);
  assert.equal(await crashed.advance({ state, now: now + EVERY_MS, bad: true }), 'checking');
  crashed.child.kill('SIGKILL');
  await crashed.exited;
  const standIn = spawn('/bin/sleep', ['60'], { stdio: 'ignore' });
  const exited = once(standIn, 'exit');
  t.after(async () => { if (standIn.exitCode === null && standIn.signalCode === null) standIn.kill('SIGTERM'); await exited; });
  const lock = path.join(state, 'agents.lock');
  const [owner] = fs.readdirSync(lock);
  fs.renameSync(path.join(lock, owner), path.join(lock, owner.replace(/^owner-\d+-/, `owner-${standIn.pid}-`)));
  const recovered = await simultaneous(t, { state, now: now + EVERY_MS, bad: true });
  assert.equal(recovered.started.filter((s) => s === 'checking').length, 1);
  assert.equal(recovered.checked.filter((s) => s === 'telling').length, 1);
  assert.equal(standIn.exitCode, null, 'recovery neither waits for nor stops the unrelated program');
  assert.equal(fs.readFileSync(path.join(state, 'notices.jsonl'), 'utf8').trim().split('\n').length, 1);
  assert.equal((await simultaneous(t, { state, now: now + 2 * EVERY_MS, bad: true })).checked.includes('telling'), false);
  const healthy = await simultaneous(t, { state, now: now + 3 * EVERY_MS, bad: false });
  assert.equal(healthy.checked.filter((s) => s === 'telling').length, 1);
});

for (const [empty, noBirth, noSignal] of [[true, false, false], [true, true, true], [false, false, true], [false, true, false]]) test(`three checks recover a legacy ${empty ? 'empty' : 'recorded'} marker (birth probe: ${!noBirth}, signal permission: ${!noSignal})`, {
  timeout: 15000,
  skip: process.platform === 'win32' && 'requires real POSIX directory admission',
}, async (t) => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-legacy-native-'));
  t.after(() => fs.rmSync(state, { recursive: true, force: true }));
  const now = Date.parse('2026-12-21T12:00:00Z');
  await simultaneous(t, { state, now, bad: true });
  const crashed = await observe(t);
  assert.equal(await crashed.advance({ state, now: now + EVERY_MS, bad: true }), 'checking');
  const lock = path.join(state, 'agents.lock'), [published] = fs.readdirSync(lock);
  const owner = `owner-${crashed.child.pid}-00000000-0000-4000-8000-000000000001`;
  fs.renameSync(path.join(lock, published), path.join(lock, owner));
  if (empty) fs.writeFileSync(path.join(lock, owner), '');
  const due = { state, now: now + EVERY_MS, bad: true, noBirth, noSignal };
  assert.deepEqual((await simultaneous(t, due)).started, ['skipped', 'skipped', 'skipped']);
  crashed.child.kill('SIGKILL');
  await crashed.exited; // independent test evidence: the actual checker is gone
  const standIn = spawn('/bin/sleep', ['60'], { stdio: 'ignore' });
  const exited = once(standIn, 'exit');
  t.after(async () => { if (standIn.exitCode === null && standIn.signalCode === null) standIn.kill('SIGTERM'); await exited; });
  const marker = path.join(lock, owner.replace(/^owner-\d+-/, `owner-${standIn.pid}-`));
  fs.renameSync(path.join(lock, owner), marker);
  const next = await simultaneous(t, due);
  assert.equal(standIn.exitCode, null);
  assert.equal(next.started.filter((s) => s === 'checking').length, 1);
  assert.equal(next.checked.filter((s) => s === 'telling').length, 1);
  const recovery = await simultaneous(t, { ...due, now: due.now + EVERY_MS, bad: false });
  assert.equal(recovery.checked.filter((s) => s === 'telling').length, 1);
  const notices = fs.readFileSync(path.join(state, 'notices.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(notices.map((s) => /healthy again/.test(s)), [false, true]);
});

if (process.platform === 'linux') test('without flock or a boot ID, checks still exclude a possible owner and recover after exit', { timeout: 15000 }, async (t) => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-no-flock-'));
  t.after(() => fs.rmSync(state, { recursive: true, force: true }));
  const args = { state, now: Date.parse('2026-12-21T12:00:00Z'), bad: true, noBirth: true, noFlock: true };
  await simultaneous(t, args);
  args.now += EVERY_MS;
  const owner = await observe(t);
  assert.equal(await owner.advance(args), 'checking');
  assert.deepEqual((await simultaneous(t, args)).started, ['skipped', 'skipped', 'skipped']);
  owner.child.send('exit');
  await owner.finished();
  const lock = path.join(state, 'agents.lock'), [name] = fs.readdirSync(lock);
  const uncertain = path.join(lock, name.replace(/^owner-\d+-/, `owner-${process.pid}-`));
  fs.renameSync(path.join(lock, name), uncertain);
  assert.deepEqual((await simultaneous(t, { ...args, noSignal: true })).started, ['skipped', 'skipped', 'skipped']);
  fs.renameSync(uncertain, path.join(lock, name));
  assert.equal((await simultaneous(t, args)).checked.filter((s) => s === 'telling').length, 1);
});

for (const noBirth of [false, true]) test(`a live checker excludes peers and after exit a signal-denied replacement cannot silence the notice (birth probe: ${!noBirth})`, {
  timeout: 15000, skip: process.platform === 'win32' && 'requires POSIX admission',
}, async (t) => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-no-birth-'));
  t.after(() => fs.rmSync(state, { recursive: true, force: true }));
  const args = { state, now: Date.parse('2026-12-21T12:00:00Z'), bad: true, noBirth, noSignal: true };
  await simultaneous(t, args);
  args.now += EVERY_MS;
  const owner = await observe(t);
  assert.equal(await owner.advance(args), 'checking');
  assert.deepEqual((await simultaneous(t, args)).started, ['skipped', 'skipped', 'skipped']);
  owner.child.send('exit');
  await owner.finished();
  const lock = path.join(state, 'agents.lock'), [name] = fs.readdirSync(lock);
  // The previous release must still recognize the marker and be able to retire it on ESRCH.
  assert.match(name, /^owner-[1-9]\d*-[0-9a-f-]{36}$/);
  const record = fs.readFileSync(path.join(lock, name), 'utf8');
  if (noBirth) assert.equal(record, '');
  else if (record) assert.match(record, /^(linux:[0-9a-f-]{36}:\d+|darwin:\d+:\d+)$/);
  // The unrelated process has the old number but cannot be signalled.
  fs.renameSync(path.join(lock, name), path.join(lock, name.replace(/^owner-\d+-/, `owner-${process.pid}-`)));
  const next = await simultaneous(t, args);
  if (process.platform === 'linux' && !record && !fs.existsSync('/usr/bin/flock')) {
    assert.deepEqual(next.started, ['skipped', 'skipped', 'skipped']);
    return;
  }
  assert.equal(next.started.filter((s) => s === 'checking').length, 1);
  assert.equal(next.checked.filter((s) => s === 'telling').length, 1);
  const notices = fs.readFileSync(path.join(state, 'notices.jsonl'), 'utf8').trim().split('\n');
  assert.equal(notices.length, 1);
  assert.match(notices[0], /test-job: not loaded/);
});

for (const noBirth of [false, true]) test(`a stop at owner creation leaves only private staging (birth probe: ${!noBirth})`, {
  timeout: 15000, skip: process.platform === 'win32' && 'requires POSIX admission',
}, async (t) => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-staging-'));
  t.after(() => fs.rmSync(state, { recursive: true, force: true }));
  const args = { state, now: Date.parse('2026-12-21T12:00:00Z'), bad: true, noBirth };
  const writer = await observe(t);
  writer.child.send({ ...args, stopBeforeWrite: true });
  await writer.finished();
  const [staging] = fs.readdirSync(state);
  assert.match(staging, /^agents\.lock\.owner-/);
  assert.equal(fs.statSync(path.join(state, staging, fs.readdirSync(path.join(state, staging))[0])).size, 0);
  assert.equal(fs.existsSync(path.join(state, 'agents.lock')), false);
  assert.equal((await simultaneous(t, args)).started.filter((s) => s === 'checking').length, 1);
});

test('three simultaneous observers send one notice per failure and recovery, including later cycles and failed sends', { timeout: 15000, skip: process.platform === 'win32' && 'launchd uses POSIX directory replacement; covered by Linux CI' }, async (t) => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-concurrent-'));
  t.after(() => fs.rmSync(state, { recursive: true, force: true }));
  const notices = () => fs.existsSync(path.join(state, 'notices.jsonl')) ? fs.readFileSync(path.join(state, 'notices.jsonl'), 'utf8').trim().split('\n').map(JSON.parse) : [];
  let now = Date.parse('2026-12-21T12:00:00Z');
  for (let i = 0; i < 2; i++) {
    await pass({ state, now, check: async () => [{ label: 'test-job', state: 'failing', why: 'not loaded' }], tell: async () => ({ ok: true }) });
    now += EVERY_MS;
  }
  for (const [bad, ok, count] of [[false, true, 1], [false, true, 1], [true, true, 1], [true, false, 2], [true, true, 3], [false, false, 4], [false, true, 5], [true, true, 5], [true, true, 6], [false, true, 7]]) {
    const result = await simultaneous(t, { state, now, bad, ok });
    assert.equal(notices().length, count);
    assert.equal(result.started.filter((s) => s === 'checking').length, 1, 'admission precedes the asynchronous job check');
    assert.equal((await simultaneous(t, { state, now: now + 30000, bad, ok })).started.every((s) => s === 'skipped'), true, 'the existing pacing still applies');
    now += EVERY_MS;
  }
  assert.deepEqual(notices().map((s) => /healthy again/.test(s)), [true, false, false, true, true, false, true]);
});

test('a live observer keeps admission through a long check and notice, and a crashed observer does not hold it forever', { timeout: 15000, skip: process.platform === 'win32' && 'launchd uses POSIX directory replacement; covered by Linux CI' }, async (t) => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-owner-'));
  t.after(() => fs.rmSync(state, { recursive: true, force: true }));
  const now = Date.parse('2026-12-21T12:00:00Z');
  const seed = await simultaneous(t, { state, now, bad: true });
  assert.equal(seed.started.filter((s) => s === 'checking').length, 1);
  const owner = await observe(t);
  assert.equal(await owner.advance({ state, now: now + EVERY_MS, bad: true }), 'checking');
  assert.equal((await simultaneous(t, { state, now: now + 3 * EVERY_MS, bad: false })).started.every((s) => s === 'skipped'), true);
  assert.equal(await owner.advance('checked'), 'telling');
  assert.equal((await simultaneous(t, { state, now: now + 4 * EVERY_MS, bad: false })).started.every((s) => s === 'skipped'), true);
  assert.equal(await owner.advance('told'), 'done');
  await owner.finished();

  const crashed = await observe(t);
  assert.equal(await crashed.advance({ state, now: now + 5 * EVERY_MS, bad: false }), 'checking');
  crashed.child.kill('SIGKILL');
  await crashed.exited;
  const recovered = await simultaneous(t, { state, now: now + 5 * EVERY_MS, bad: false });
  assert.equal(recovered.checked.filter((s) => s === 'telling').length, 1);
  const notices = fs.readFileSync(path.join(state, 'notices.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(notices.length, 2);
  assert.match(notices[1], /healthy again/);
});

test('an exception releases admission and an interrupted dead-owner retirement cannot block the next pass', { skip: process.platform === 'win32' && 'launchd uses POSIX directory replacement; covered by Linux CI' }, async (t) => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-interrupted-'));
  t.after(() => fs.rmSync(state, { recursive: true, force: true }));
  const options = { state, now: Date.parse('2026-12-21T12:00:00Z'), check: async () => { throw new Error('test check failed'); } };
  await assert.rejects(pass(options), /test check failed/);
  fs.mkdirSync(path.join(state, 'agents.lock'));
  assert.ok(await pass({ ...options, check: async () => [] }));
});

test('launchd\'s own record decides: loaded, started and exited 0, or running when it should always run', () => {
  assert.equal(judge({}).state, 'ok');
  assert.equal(judge({ state: 'running', pid: 9, exit: '(never exited)' }, { keepAlive: true }).why, 'running (pid 9)');
  assert.equal(judge({ exit: '1' }).why, 'its last run exited 1');
  assert.equal(judge({ state: 'running', pid: 9, exit: '1' }).state, 'failing', 'the job doing the check still shows its own last run');
  assert.equal(judge({ exit: null }).why, 'its last run was stopped by a signal');
  assert.equal(judge({ runs: 0, exit: '(never exited)' }).why, 'loaded, but it did not start');
  assert.equal(judge({}, { keepAlive: true }).state, 'failing');
  assert.equal(judgeAgent({ label: 'x', a: { loaded: false } }).why, 'not loaded');
  assert.equal(judgeAgent({ label: 'x', held: true, a: { loaded: false } }).state, 'off');
});

test('the jobs checked are the ones installed on this Mac, and one switched off on purpose is shown, not failed', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, 'Library', 'LaunchAgents');
  fs.mkdirSync(dir, { recursive: true });
  const put = (n, more) => fs.writeFileSync(path.join(dir, `${n}.plist`), agentPlist({ label: n, program: ['x'], log: '/dev/null', ...more }));
  put('bot.ouro.housesitter.heartbeat'); put('bot.ouro.housesitter.keep-awake', { keepAlive: true }); put('bot.ouro.housesitter.copilot-resume'); put('bot.ouro.housesitter.load-shed'); put('com.example.other');
  const launchctl = async ([verb, target]) => {
    if (verb === 'print-disabled') return { code: 0, stdout: '\t"bot.ouro.housesitter.copilot-resume" => disabled\n\t"bot.ouro.housesitter.heartbeat" => enabled\n' };
    return target.endsWith('heartbeat') ? { code: 0, stdout: print({}) } : { code: 113, stdout: '' };
  };
  const agents = await checkAgents({ home, uid: 501, launchctl, held: ['bot.ouro.housesitter.load-shed'] });
  assert.deepEqual(agents.map((a) => [a.label.split('.').at(-1), a.state]), [['copilot-resume', 'off'], ['heartbeat', 'ok'], ['keep-awake', 'failing'], ['load-shed', 'off']]);
  assert.match(renderAgents(agents), /jobs: 1 of 2 healthy; switched off: copilot-resume \(launchctl\), load-shed \(config\)\n  ✗ keep-awake: not loaded/);
});

test('a Mac that updates Housesitter by itself fails the check without Shepherd, unless that is off on purpose; another computer is not asked', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, 'Library', 'LaunchAgents');
  fs.mkdirSync(dir, { recursive: true });
  const put = (n) => fs.writeFileSync(path.join(dir, `${n}.plist`), agentPlist({ label: n, program: ['x'], log: '/dev/null' }));
  const check = async (held, disabled = '', running = false) => (await checkAgents({ home, uid: 501, held, launchctl: async ([verb, target]) => (verb === 'print-disabled' ? { code: 0, stdout: disabled } : target.endsWith('.shepherd') && !running ? { code: 113, stdout: '' } : { code: 0, stdout: print({}) }) })).filter((a) => a.label === 'bot.ouro.shepherd').map((a) => [a.state, a.why]);
  put('bot.ouro.housesitter.heartbeat');
  assert.deepEqual(await check([]), []);
  put('bot.ouro.housesitter.deploy-housesitter');
  assert.deepEqual(await check([]), [['failing', 'not installed']]);
  assert.deepEqual(await check(['bot.ouro.shepherd']), [['off', 'config']]);
  assert.deepEqual(await check([], '\t"bot.ouro.shepherd" => disabled\n'), [['off', 'launchctl']]);
  assert.equal((await check([], '', true))[0][1] === 'not installed', false, 'one that is loaded from another file is not missing');
  put('bot.ouro.shepherd');
  assert.deepEqual(await check([], '', true), [['ok', 'its last run exited 0']]);
});

test('Shepherd being added is not told, and does not count as the first of two failures', async (t) => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-adding-')); t.after(() => fs.rmSync(state, { recursive: true, force: true }));
  const told = [], gone = { label: 'bot.ouro.shepherd', state: 'failing', why: 'not installed', runs: null, missing: true }, adding = { ...gone, no_answer: true };
  const counts = [];
  for (const [i, a] of [adding, adding, gone, gone].entries()) { await pass({ state, now: i * EVERY_MS + 1e12, check: async () => [a], tell: async (text) => { told.push(text); return { ok: true }; } }); counts.push(told.length); }
  assert.deepEqual(counts, [0, 0, 0, 1]);
  assert.match(told[0], /housesitter doctor says how to add it/);

  const other = { label: 'bot.ouro.housesitter.hold', state: 'failing', why: 'not loaded', runs: null };
  for (const [i, a] of [gone, gone, adding, adding, gone, gone].entries()) { await pass({ state, now: (i + 9) * EVERY_MS + 1e12, check: async () => [a, other], tell: async (text) => { told.push(text); return { ok: true }; } }); }
  assert.equal(told.length, 2, 'both told once, whatever the hourly run is doing');
});

test('one failed run in the middle of a long rate limit is not told, nor is the limit told again', async (t) => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-rate-')); t.after(() => fs.rmSync(state, { recursive: true, force: true }));
  const told = []; const label = 'bot.ouro.housesitter.fleet-run'; let runs = 0;
  const limit = { label, state: 'failing', kind: 'rate-limit', why: "GitHub's rate limit has prevented fleet reads" };
  const exit = { label, state: 'failing', why: 'its last run exited 1', bad_run: true };
  for (const [i, a] of [limit, limit, exit, limit, exit, limit, limit].entries()) await pass({ state, now: i * EVERY_MS + 1e12, check: async () => [{ ...a, runs: ++runs }], tell: async (text) => { told.push(text); return { ok: true }; } });
  assert.equal(told.length, 1); assert.match(told[0], /rate limit/);
});

test('a sustained fleet rate limit is reported and clears after reading resumes', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-rate-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const launchDir = path.join(home, 'Library', 'LaunchAgents');
  const config = path.join(home, 'config.json');
  const limit = path.join(home, 'fleet-run-rate-limit.json');
  const label = 'bot.ouro.housesitter.fleet-run';
  fs.mkdirSync(launchDir, { recursive: true });
  fs.writeFileSync(path.join(launchDir, `${label}.plist`), agentPlist({ label, program: ['x'], log: '/dev/null' }));
  const start = Date.parse('2026-12-21T12:00:00Z');
  fs.writeFileSync(limit, JSON.stringify({ since: start, retry_at: start + 3600000 }));
  const launchctl = async ([verb]) => ({ code: 0, stdout: verb === 'print-disabled' ? '' : print({}) });
  const check = (now) => checkAgents({ home, config, uid: 501, launchctl, held: [], now });
  assert.equal((await check(start + FLEET_LIMIT_MS - 1))[0].state, 'ok');
  assert.match((await check(start + FLEET_LIMIT_MS))[0].why, /GitHub's rate limit has prevented fleet reads/);
  const told = [];
  const report = async (now) => pass({ state: home, now, check: () => check(now), tell: async (text) => { told.push(text); return { ok: true }; } });
  await report(start + FLEET_LIMIT_MS);
  await report(start + FLEET_LIMIT_MS + EVERY_MS);
  assert.match(told[0], /GitHub's rate limit/);
  assert.doesNotMatch(told[0], /sign.in/);
  fs.rmSync(limit);
  await report(start + FLEET_LIMIT_MS + 2 * EVERY_MS);
  assert.match(told[1], /healthy again/);
});

test('a failure is told once, on the second check that finds it, and again when every job runs', async (t) => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-'));
  t.after(() => fs.rmSync(state, { recursive: true, force: true }));
  const told = [];
  let bad = true, up = false, now = Date.parse('2026-12-21T12:00:00Z');
  const step = () => { now += EVERY_MS; return pass({ state, now, check: async () => [bad ? { label: 'a', state: 'failing', why: 'not loaded' } : { label: 'a', state: 'ok', why: 'x' }], tell: async (m) => { told.push(m); return { ok: up }; } }); };
  await step(); assert.equal(told.length, 0);
  await step(); assert.equal(told.length, 1);
  up = true;
  await step(); assert.equal(told.length, 2, 'a message that did not arrive is tried again');
  await step(); assert.equal(told.length, 2);
  assert.equal(await pass({ state, now: now + 30000, tell: null, check: null }), null, 'not due yet');
  bad = false;
  await step(); assert.match(told[2], /healthy again/);
  await step(); assert.equal(told.length, 3);
});

test('one bad run seen twice is one stumble: it is told when the next run goes bad too', async (t) => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-'));
  t.after(() => fs.rmSync(state, { recursive: true, force: true }));
  const told = [];
  let runs = 4, now = Date.parse('2026-12-21T12:00:00Z');
  const step = () => { now += EVERY_MS; return pass({ state, now, check: async () => [judgeAgent({ label: 'hold', a: { loaded: true, runs, exit: 1 } })], tell: async (m) => { told.push(m); return { ok: true }; } }); };
  await step(); await step(); await step();
  assert.equal(told.length, 0);
  runs = 5; await step();
  assert.match(told[0], /hold: its last run exited 1/);
});

test('a job whose runs fail is named with the line it failed on, and only from that run', async (t) => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-'));
  t.after(() => fs.rmSync(state, { recursive: true, force: true }));
  const log = path.join(state, 'hold.log');
  const alarm = async (text) => {
    fs.rmSync(path.join(state, 'agents.json'), { force: true });
    fs.writeFileSync(log, text);
    let now = Date.parse('2026-12-21T12:00:00Z'), runs = 0, told;
    for (let i = 0; i < 2; i++) await pass({ state, now: now += EVERY_MS, check: async () => [{ ...judgeAgent({ label: 'hold', a: { loaded: true, runs: ++runs, exit: 1 } }), log }], tell: async (m) => { told = m; return { ok: true }; } });
    return told;
  };
  const end = 'housesitter: launchctl would not turn some jobs off: see the rows above\n';
  assert.match(await alarm(`✗ com.example.old: gone\n${end}com.example.a: unload it\n✗ com.example.b: still loaded\n${end}`), /hold: its last run exited 1: com\.example\.b: still loaded \(its log: /);
  assert.match(await alarm(`✗ com.example.old: gone\n${end}com.example.a: unload it\n`), /hold: its last run exited 1 \(its log: /);
});

test('the agent is not sent to load a disk cleaner somebody may have unloaded to keep files', async (t) => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-'));
  t.after(() => fs.rmSync(state, { recursive: true, force: true }));
  for (const [label, warned] of [['bot.ouro.housesitter.build-sweep', true], ['bot.ouro.housesitter.disk-prune', true], ['bot.ouro.housesitter.heartbeat', false]]) {
    const told = [];
    let now = Date.parse('2026-12-21T12:00:00Z');
    fs.rmSync(path.join(state, 'agents.json'), { force: true });
    for (let i = 0; i < 2; i++) { now += EVERY_MS; await pass({ state, now, check: async () => [judgeAgent({ label, a: { loaded: false } })], tell: async (m) => { told.push(m); return { ok: true }; } }); }
    assert.equal(told.length, 1);
    assert.equal(/don't load one again unless whoever looks after this Mac wants it/.test(told[0]), warned, label);
  }
});
