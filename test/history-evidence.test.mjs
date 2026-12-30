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

async function decisions(home, id, bytes, compressed) {
  const dir = path.join(home, 'session-state', id);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, compressed ? 'events.jsonl.gz' : 'events.jsonl');
  fs.writeFileSync(file, compressed ? zlib.gzipSync(bytes) : bytes);
  const now = Date.parse('2026-11-16T12:00:00Z'), old = new Date(now - 10 * 3600000);
  fs.utimesSync(file, old, old);
  const deps = realHygieneDeps({
    home, copilotHome: home, state: path.join(home, 'state'), canon: (p) => p, drains: () => new Set(),
    q: async (sql) => sql.includes('LEFT JOIN worktrees') ? [{ id, dir, running: 0, loc: 'local', updated: old.toISOString() }] : [],
  });
  const [session] = await deps.sessions(HYGIENE, now);
  session.tips = () => [{ hung: false, dirty: false, unpushed: false, landedBy: 'in origin/main' }];
  return [whyKeepSession(session, now), await sessionWaits(dir)];
}

for (const compressed of [false, true]) {
  const format = compressed ? 'gzip' : 'plain';
  test(`${format}: a multiline label or a generated ID cannot hide a running shell`, async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'history-id-'));
    const output = event('tool.output', { text: 'x'.repeat(5 * 1024 * 1024) });
    const end = (shellId) => event('system.notification', { kind: { shellId } });
    for (const [shellId, description, result, actual] of [
      ['watch', 'watch\nrelease', 'Started', 'watch'],
      ['release 2', 'watch', 'Started', 'release 2'],
      [undefined, 'watch', { content: '<shellId: generated-42 running>' }, 'generated-42'],
    ]) {
      const lines = [
        event('tool.execution_start', { toolName: 'bash', toolCallId: 'b', arguments: { mode: 'async', description, shellId } }),
        event('tool.execution_complete', { toolCallId: 'b', result }), output, end('release'), event('session.task_complete'),
      ];
      const check = () => decisions(home, 'fixture', lines.join('\n'), compressed);
      assert.deepEqual(await check(), ['it waits on background work', 'it waits on background work'], actual);
      lines.push(end(actual));
      assert.deepEqual(await check(), [null, null], actual);
    }
  });

  test(`${format}: a large synchronous tool result does not determine whether a shell is open`, async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'history-result-'));
    const output = [
      event('tool.execution_start', { toolName: 'view', toolCallId: 'v' }),
      event('tool.execution_complete', { toolCallId: 'v', result: { content: 'x'.repeat(5 * 1024 * 1024) } }),
      event('session.task_complete'),
    ];
    const check = () => decisions(home, 'fixture', output.join('\n'), compressed);
    assert.deepEqual(await check(), [null, null]);
    output.unshift(event('tool.execution_start', { toolName: 'bash', toolCallId: 'b', arguments: { mode: 'async' } }),
      event('tool.execution_complete', { toolCallId: 'b', result: 'shellId: generated-42' }));
    assert.deepEqual(await check(), ['it waits on background work', 'it waits on background work']);
    output.push(event('system.notification', { kind: { shellId: 'generated-42' } }));
    assert.deepEqual(await check(), [null, null]);
  });

  test(`${format}: malformed UTF-8 cannot erase a launch from the evidence`, async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'history-invalid-'));
    const bytes = Buffer.from([event('tool.execution_start'), event('session.task_complete')].join('\n'));
    bytes[bytes.indexOf('tool.')] = 0xff;
    assert.deepEqual(await decisions(home, 'fixture', bytes, compressed), ['its history could not be read', 'its history could not be read']);
  });

  test(`${format}: long read results still allow a later end, and structured output can finish`, async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'history-read-'));
    const finish = event('session.task_complete');
    const launch = (shellId) => [
      event('tool.execution_start', { toolCallId: 'b', toolName: 'bash', arguments: { mode: 'async', shellId } }),
      event('tool.execution_complete', { toolCallId: 'b', result: 'Started' }),
    ];
    const start = launch('build');
    const read = (content, shellId = 'build') => [
      ...launch(shellId),
      event('tool.execution_start', { toolCallId: 'r', toolName: 'read_bash', arguments: { shellId } }),
      event('tool.execution_complete', { toolCallId: 'r', result: { content } }),
    ];
    const check = (events) => decisions(home, 'fixture', [...events, finish].join('\n'), compressed);
    const running = ['it waits on background work', 'it waits on background work'];
    const lines = read('x'.repeat(9 * 1024 * 1024));
    assert.deepEqual(await check(lines), running);
    assert.deepEqual(await check([...lines, event('system.notification', { kind: { shellId: 'build' } })]), [null, null]);
    assert.deepEqual(await check([...lines, event('session.shutdown')]), [null, null]);
    assert.deepEqual(await check(read(`${'x'.repeat(5 * 1024 * 1024)} file not found\n<shellId: build still running>`)), running);
    assert.deepEqual(await check(read(`${'x'.repeat(9 * 1024 * 1024)}\nfile not found`)), running);
    for (const id of ['build', 'w'.repeat(512)]) {
      assert.deepEqual(await check(read(`${'x'.repeat(9 * 1024 * 1024)}\nno shell profile: file not found`, id)), running);
      assert.deepEqual(await check(read(`${'x'.repeat(9 * 1024 * 1024)}\n<shellId: ${id} completed with exit code 0>`, id)), [null, null]);
    }
    for (const result of [Array(5120).fill('x'.repeat(1024)), Array(36864).fill('x'.repeat(253)), Array(9216).fill({ text: 'x'.repeat(1024) })]) {
      const structured = [
        event('tool.execution_start', { toolCallId: 'v', toolName: 'view' }),
        event('tool.execution_complete', { toolCallId: 'v', result }),
      ];
      assert.deepEqual(await check(structured), [null, null]);
      assert.deepEqual(await check([...start, ...structured]), running);
      assert.deepEqual(await check([...start, ...structured, event('session.shutdown')]), [null, null]);
      if (structured[1].length > 8 * 1024 * 1024) {
        const bad = structured[1].replace('"result":[', `"result":[${' '.repeat(65536)},`);
        assert.deepEqual(await check([structured[0], bad]), ['its history could not be read', 'its history could not be read']);
      }
    }
  });
}

test('a plain history appearing during a gzip read invalidates the finished snapshot', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'history-replaced-'));
  const create = fs.createReadStream;
  t.mock.method(fs, 'createReadStream', (file, options) => {
    const stream = create(file, options);
    if (file.endsWith('.gz')) stream.once('open', () => fs.writeFileSync(file.slice(0, -3), [
      event('tool.execution_start', { toolName: 'bash', toolCallId: 'b', arguments: { mode: 'async' } }),
      event('tool.execution_complete', { toolCallId: 'b', result: 'shellId: new' }),
    ].join('\n')));
    return stream;
  });
  const [ordinary, low] = await decisions(home, 'fixture', event('session.task_complete'), true);
  assert.equal(ordinary, 'its history could not be read');
  assert.equal(low, 'it waits on background work');
});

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
  const starts = Array.from({ length: 50 }, (_, i) => [
    event('tool.execution_start', { toolCallId: String(i), toolName: 'bash', arguments: { mode: 'async', shellId: String(i) } }),
    event('tool.execution_complete', { toolCallId: String(i), result: `shellId: ${i} ${'x'.repeat(100000)}` }),
  ]).flat();
  const ends = Array.from({ length: 50 }, (_, i) => event('system.notification', { kind: { shellId: String(i) } }));
  const output = event('tool.output', { text: 'x'.repeat(5 * 1024 * 1024) });
  for (const [name, lines] of [['delayed', [...starts, ...ends]], ['large', [output]]]) {
    for (const compressed of [false, true]) {
      const text = `${[event('session.start'), ...lines, event('session.task_complete')].join('\n')}\n`;
      assert.deepEqual(await decisions(root, `${name}-${compressed}`, text, compressed), [null, null]);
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
