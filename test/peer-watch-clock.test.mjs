// peer watch against a fake clock. In a file of its own, because Node runs each file as its own process: a fake clock in the
// one that also reads the stand-in GitHub over HTTP can break fetch's own timers after a test has ended.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { peerWatch } from '../src/peer-watch.mjs';
import { startTurn } from '../src/recovery.mjs';

const scratchRoot = process.env.TMPDIR; // the sandbox setup.mjs removes
const watchLog = (dir) => fs.readFileSync(path.join(dir, 'peer-watch.log'), 'utf8').trim().split('\n');
const watchState = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'peer-watch.json'), 'utf8'));

test('peer watch records acceptance before a three-minute turn ends, even if its reply is lost', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: Date.parse('2026-11-09T12:00:00Z') });
  const dir = fs.mkdtempSync(path.join(scratchRoot, 'peer-'));
  const db = path.join(dir, 'AgentBundles', 'ada.ouro', 'state', 'ouro.db');
  fs.mkdirSync(path.dirname(db), { recursive: true });
  fs.writeFileSync(db, '');
  const messages = [{ id: 'a1', text: 'one', at: '2026-11-09T11:59:00Z' }];
  const p = { peek: async () => ({ messages }), flush: async () => ({}) };
  const journal = new Set(), attempts = [], finished = [];
  const spawn = (file, argv) => {
    assert.equal(file, path.join(dir, '.local', 'bin', 'ouro-v2'));
    assert.deepEqual(argv.slice(0, 3), ['run-turn', '--bundle', path.join(dir, 'AgentBundles', 'ada.ouro')]);
    assert.match(argv[argv.indexOf('--session') + 1], /^peer-[0-9a-f]{64}$/);
    const key = argv[argv.indexOf('--inbound-key') + 1];
    assert.ok(argv.includes('--inbound-key') && key);
    assert.match(argv[argv.indexOf('--why') + 1], /relays what Housesitter/);
    attempts.push(argv[argv.indexOf('--message') + 1]);
    const child = new EventEmitter();
    child.unref = () => {};
    journal.add(key);
    setTimeout(() => { finished.push(key); child.emit('exit', 1); }, 180000);
    return child;
  };
  const watch = () => peerWatch({
    p, dir, home: dir, agent: 'ada', ouro: '/bin/ouro', bin: 'hs', probe: async () => true,
    exec: async () => assert.fail('ouro msg would start an unkeyed turn'),
    has: (key) => journal.has(key), turn: (opts) => startTurn({ ...opts, spawn }),
  });
  for (let minute = 0; minute <= 5; minute++) {
    if (minute === 2) messages.push({ id: 'a2', text: 'two', at: '2026-11-09T12:02:00Z' });
    const tick = watch().tick();
    await new Promise(setImmediate);
    t.mock.timers.tick(500);
    await tick;
    assert.deepEqual(watchState(dir).woken, messages.map((m) => m.id));
    assert.equal(finished.length, Number(minute >= 3) + Number(minute >= 5));
    t.mock.timers.tick(59500);
  }
  assert.equal(attempts.length, 2);
  assert.match(attempts[1], /id a2\] two/);
  assert.doesNotMatch(attempts[1], /id a1/);
  assert.doesNotMatch(watchLog(dir).join('\n'), /wake failed|retry/);
  assert.equal(fs.existsSync(path.join(dir, 'peer-seen.json')), false);
});

function timedPeerWatch(t, ids, onStart) {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: Date.parse('2026-11-09T12:00:00Z') });
  const dir = fs.mkdtempSync(path.join(scratchRoot, 'peer-'));
  const messages = ids.map((id) => ({ id, text: `note ${id}`, at: '2026-11-09T11:59:00Z' }));
  const p = { peek: async () => ({ messages }), flush: async () => ({}) };
  const attempts = [], journal = new Set(), turns = [];
  const spawn = (_, argv, { stdio }) => {
    const key = argv[argv.indexOf('--inbound-key') + 1];
    assert.ok(argv.includes('--inbound-key') && key);
    attempts.push(key);
    const child = Object.assign(new EventEmitter(), { unref() {} });
    const accept = () => {
      if (journal.has(key)) return;
      journal.add(key);
      turns.push(key);
    };
    const reply = onStart(attempts.length, accept, () => child.emit('exit', 0));
    if (reply) fs.writeSync(stdio[1], reply);
    return child;
  };
  const tick = async (ms = 0) => {
    const pending = peerWatch({
      p, dir, home: dir, ouro: '/bin/ouro', bin: 'hs', probe: async () => true, has: (key) => journal.has(key),
      exec: async () => ({ code: 1, stderr: 'ada runs on ouro-v2' }),
      turn: (opts) => startTurn({ ...opts, spawn }),
    }).tick();
    await new Promise(setImmediate);
    t.mock.timers.tick(ms);
    await pending;
  };
  return { dir, messages, attempts, turns, tick };
}

test('peer watch counts a four-second rest with no reply text only when its own key was accepted', async (t) => {
  const { dir, messages, attempts, tick } = timedPeerWatch(t, ['a3', 'a4'], (attempt, accept, exit) => {
    if (attempt === 1 || attempt === 4) accept();
    setTimeout(exit, 4000);
    if (attempt === 3) return 'completed: done\n'; // even a reply is not a receipt
  });
  await tick(4000);
  assert.deepEqual(watchState(dir).woken, ['a3', 'a4']);
  t.mock.timers.tick(15 * 60000);
  await tick();
  assert.equal(attempts.length, 1, 'a silent rest is not a reason to replay the pair');
  assert.doesNotMatch(watchLog(dir).join('\n'), /failed|unconfirmed|retry/);

  messages.push({ id: 'a5', text: 'another note', at: new Date().toISOString() });
  await tick(4000);
  assert.notEqual(attempts[1], attempts[0]);
  assert.deepEqual(watchState(dir).woken, ['a3', 'a4'], 'the old receipt and a clean silent exit are not a receipt for a5');
  assert.match(watchLog(dir).at(-1), /wake unconfirmed: no receipt.*retry in 60 s/);
  t.mock.timers.tick(60000);
  await tick(4000);
  assert.equal(attempts.length, 3);
  assert.equal(attempts[2], attempts[1]);
  assert.deepEqual(watchState(dir).woken, ['a3', 'a4'], 'reply text without the matching key is not acceptance either');
  assert.match(watchLog(dir).at(-1), /wake unconfirmed: no receipt.*retry in 120 s/);
  t.mock.timers.tick(120000);
  await tick(4000);
  assert.equal(attempts[3], attempts[1]);
  assert.deepEqual(watchState(dir).woken, ['a3', 'a4', 'a5']);
});

test('peer watch never treats a running client as acceptance and notices a late receipt during backoff', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: Date.parse('2026-11-09T12:00:00Z') });
  const dir = fs.mkdtempSync(path.join(scratchRoot, 'peer-'));
  const messages = [{ id: 'b4', text: 'four', at: '2026-11-09T11:59:00Z' }];
  const p = { peek: async () => ({ messages }), flush: async () => ({}) };
  const attempts = [], journal = new Set();
  const watch = () => peerWatch({
    p, dir, ouro: '/bin/ouro', bin: 'hs', probe: async () => true, has: (key) => journal.has(key),
    exec: async () => ({ code: 1, stderr: 'ada runs on ouro-v2' }),
    turn: (opts) => startTurn({ ...opts, spawn: () => {
      attempts.push(opts.inboundKey);
      return Object.assign(new EventEmitter(), { unref() {} });
    } }),
  });
  const tick = watch().tick();
  await new Promise(setImmediate);
  t.mock.timers.tick(60000);
  await tick;
  assert.match(watchLog(dir).at(-1), /wake unconfirmed: no receipt from ouro-v2; retry in 60 s/);
  assert.deepEqual(watchState(dir).woken ?? [], []);
  journal.add(attempts[0]);
  t.mock.timers.tick(30000);
  await watch().tick();
  assert.deepEqual(watchState(dir).woken, ['b4']);
  assert.deepEqual(watchState(dir).waking, []);
  assert.equal(attempts.length, 1);
});

test('peer watch under load: the original request is accepted after its retry starts, but runs just one turn', async (t) => {
  const { dir, attempts, turns, tick } = timedPeerWatch(t, ['b5', 'b6'], (attempt, accept, exit) => {
    setTimeout(() => {
      accept();
      setTimeout(exit, 4000);
    }, attempt === 1 ? 130000 : 15000);
  });
  await tick(60000);
  assert.deepEqual(watchState(dir).woken ?? [], []);
  t.mock.timers.tick(60000);
  assert.deepEqual(turns, []);
  await tick(10500); // the first request was accepted at 130 s; neither client has exited
  assert.equal(attempts.length, 2);
  assert.equal(attempts[1], attempts[0]);
  assert.deepEqual(watchState(dir).woken, ['b5', 'b6']);
  t.mock.timers.tick(15 * 60000);
  await tick();
  assert.deepEqual(turns, [attempts[0]]);
  assert.equal(attempts.length, 2);
  assert.equal(watchLog(dir).filter((line) => line.includes('woke ouroboros for b5, b6')).length, 1);
});
