import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { readHistoryEvidence } from '../src/history-evidence.mjs';
import { backgroundOf } from '../src/restart-guards.mjs';
import { HYGIENE, realHygieneDeps, sessionWaits, whyKeepSession } from '../src/worktree-hygiene.mjs';

const event = (type, data = {}) => JSON.stringify({ type, data });

test('full background evidence survives the tail boundary, and a recorded end releases it', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-tail-1975-attempt-1-'));
  const start = [
    event('session.start'),
    event('tool.execution_start', { toolCallId: 's', toolName: 'bash', arguments: { mode: 'async', shellId: 'fixture-shell' } }),
    event('tool.execution_complete', { toolCallId: 's', result: 'shellId: fixture-shell' }),
  ];
  const output = Array.from({ length: 4300 }, () => event('tool.output', { text: 'x'.repeat(1024) }));
  const finish = event('session.task_complete', { summary: 'Finished.' });
  for (const compressed of [false, true]) {
    for (const end of [false, true]) {
      const lines = [...start, ...output, ...(end ? [event('system.notification', { kind: { shellId: 'fixture-shell' } })] : []), finish];
      const text = `${lines.join('\n')}\n`;
      assert.ok(Buffer.byteLength(text) > 4 * 1024 * 1024);
      const file = path.join(root, `${compressed}-${end}.jsonl${compressed ? '.gz' : ''}`);
      fs.writeFileSync(file, compressed ? zlib.gzipSync(text) : text);
      const read = await readHistoryEvidence(file, compressed);
      assert.deepEqual(backgroundOf(read.lines), [], 'the ordinary tail cannot see the start');
      assert.equal(backgroundOf(read.backgroundLines).length, end ? 0 : 1);
    }
  }
});

test('unreadable, corrupt, incomplete and over-budget evidence cannot establish completion', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-tail-1975-attempt-1-invalid-'));
  await assert.rejects(readHistoryEvidence(path.join(root, 'missing')));
  const file = path.join(root, 'invalid.jsonl');
  fs.writeFileSync(file, '{"type":');
  await assert.rejects(readHistoryEvidence(file), SyntaxError);
  fs.writeFileSync(file, 'corrupt compressed bytes');
  await assert.rejects(readHistoryEvidence(file, true));
  fs.writeFileSync(file, event('tool.execution_start', { arguments: { command: 'x'.repeat(4 * 1024 * 1024) } }));
  await assert.rejects(readHistoryEvidence(file), /record exceeds/);
});

test('a history changed during its read cannot establish completion', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-tail-1975-attempt-1-changing-'));
  const file = path.join(root, 'events.jsonl');
  fs.writeFileSync(file, `${event('session.start')}\n`);
  const create = fs.createReadStream;
  t.mock.method(fs, 'createReadStream', (path, options) => {
    const stream = create(path, options);
    stream.once('open', () => fs.appendFileSync(file, `${event('session.task_complete')}\n`));
    return stream;
  });
  await assert.rejects(readHistoryEvidence(file), /history changed/);
});

test('finished lifecycle records and output-only histories do not impose a total-size archive limit', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-tail-1975-attempt-1-finished-'));
  const completed = Array.from({ length: 50 }, (_, i) => [
    event('tool.execution_start', { toolCallId: String(i), toolName: 'bash', arguments: { mode: 'async', shellId: String(i) } }),
    event('tool.execution_complete', { toolCallId: String(i), result: `${'x'.repeat(100000)} completed with exit code 0` }),
  ]).flat();
  const plain = path.join(root, 'output.jsonl'), gzip = `${plain}.gz`;
  const fd = fs.openSync(plain, 'w');
  try {
    const output = `${event('tool.output', { text: 'x'.repeat(1024 * 1024) })}\n`;
    for (let i = 0; i < 130; i++) fs.writeSync(fd, output);
    fs.writeSync(fd, `${event('session.task_complete')}\n`);
  } finally { fs.closeSync(fd); }
  await pipeline(fs.createReadStream(plain), zlib.createGzip(), fs.createWriteStream(gzip));
  assert.deepEqual((await readHistoryEvidence(plain)).backgroundLines, []);
  assert.deepEqual((await readHistoryEvidence(gzip, true)).backgroundLines, []);
  const text = `${[...completed, event('session.task_complete')].join('\n')}\n`;
  for (const compressed of [false, true]) {
    const file = path.join(root, `completed-${compressed}.jsonl${compressed ? '.gz' : ''}`);
    fs.writeFileSync(file, compressed ? zlib.gzipSync(text) : text);
    assert.deepEqual((await readHistoryEvidence(file, compressed)).backgroundLines, []);
  }
});

test('compaction preserves all outstanding shells and Shepherd still decides when each ends', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-tail-1975-attempt-1-identities-'));
  const file = path.join(root, 'events.jsonl');
  const starts = Array.from({ length: 4 }, (_, i) => [
    event('tool.execution_start', { toolCallId: String(i), toolName: 'bash', arguments: { mode: 'async', shellId: String(i) } }),
    event('tool.execution_complete', { toolCallId: String(i), result: `shellId: ${i}` }),
  ]).flat();
  const ends = Array.from({ length: 3 }, (_, i) => event('system.notification', { kind: { shellId: String(i) } }));
  const stop = [
    event('tool.execution_start', { toolCallId: 'stop', toolName: 'stop_bash', arguments: { shellId: '3' } }),
    event('tool.execution_complete', { toolCallId: 'stop', result: 'stopped' }),
  ];
  for (const last of [[], stop, [event('session.shutdown')]]) {
    fs.writeFileSync(file, `${[...starts, ...ends, ...last, event('session.task_complete')].join('\n')}\n`);
    const read = await readHistoryEvidence(file);
    assert.equal(backgroundOf(read.backgroundLines).length, last.length ? 0 : 1);
  }
});

test('large harmless records and delayed shell completions remain eligible in both decision paths', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-tail-1975-attempt-1-delayed-'));
  const now = Date.parse('2026-11-16T12:00:00Z'), old = new Date(now - 10 * 3600000);
  const starts = Array.from({ length: 50 }, (_, i) => [
    event('tool.execution_start', { toolCallId: String(i), toolName: 'bash', arguments: { mode: 'async', shellId: String(i) } }),
    event('tool.execution_complete', { toolCallId: String(i), result: `shellId: ${i} ${'x'.repeat(100000)}` }),
  ]).flat();
  const ends = Array.from({ length: 50 }, (_, i) => event('system.notification', { kind: { shellId: String(i) } }));
  const output = event('tool.output', { text: 'x'.repeat(5 * 1024 * 1024) });
  for (const [name, lines] of [['delayed', [...starts, ...ends]], ['large', [output]]]) {
    for (const compressed of [false, true]) {
      const id = `${name}-${compressed}`, home = path.join(root, id), dir = path.join(home, 'session-state', id);
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, compressed ? 'events.jsonl.gz' : 'events.jsonl');
      const text = `${[event('session.start'), ...lines, event('session.task_complete')].join('\n')}\n`;
      fs.writeFileSync(file, compressed ? zlib.gzipSync(text) : text);
      fs.utimesSync(file, old, old);
      assert.equal(await sessionWaits(dir), null, 'the low-space gate permits completion');
      const deps = realHygieneDeps({
        home, copilotHome: home, state: path.join(home, 'state'), canon: (p) => p, drains: () => new Set(),
        q: async (sql) => sql.includes('LEFT JOIN worktrees') ? [{ id, dir, running: 0, loc: 'local', updated: old.toISOString() }] : [],
      });
      const [session] = await deps.sessions(HYGIENE, now);
      session.tips = () => [{ hung: false, dirty: false, unpushed: false, landedBy: 'in origin/main' }];
      assert.equal(whyKeepSession(session, now), null, 'the ordinary gate permits completion');
    }
  }
});

test('elided output still validates escaped strings and refuses corruption', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-tail-1975-attempt-1-escapes-'));
  const file = path.join(root, 'events.jsonl');
  const output = event('tool.output', { text: 'x\\"\\\t'.repeat(1024 * 1024) });
  fs.writeFileSync(file, `${output}\n${event('session.task_complete')}\n`);
  assert.deepEqual((await readHistoryEvidence(file)).backgroundLines, []);
  fs.writeFileSync(file, output.slice(0, -4));
  await assert.rejects(readHistoryEvidence(file));
});
