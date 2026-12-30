import fs from 'node:fs';
import zlib from 'node:zlib';
import { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { loopState } from '@ouro.bot/shepherd';

const TAIL = 4 * 1024 * 1024;
const BACKGROUND = new Set([
  'session.start', 'session.resume', 'session.shutdown',
  'tool.execution_start', 'tool.execution_complete', 'system.notification',
  'subagent.started', 'subagent.completed', 'subagent.failed',
]);
const TURN_ENDED = ['user.message', 'assistant.message', 'assistant.turn_end'].map((type) => JSON.stringify({ type, data: {} }));

// Elide long JSON strings, validating their escapes; JSON.parse still validates
// the surrounding record. Only non-background records may discard payloads.
function largeRecord() {
  const bytes = [];
  let string = false, escape = 0, keptEscape = false, count = 0, elided = false;
  const put = (byte) => { bytes.push(byte); if (bytes.length > TAIL) throw new Error('history structure exceeds its read budget'); };
  return {
    write(buf) {
      for (const byte of buf) {
        if (!string) {
          if (byte === 34) { string = true; count = 0; }
          put(byte);
        } else if (escape) {
          if (escape === -1) {
            if (![34, 92, 47, 98, 102, 110, 114, 116, 117].includes(byte)) throw new Error('invalid history string escape');
            escape = byte === 117 ? 4 : 0;
          } else {
            if (!((byte >= 48 && byte <= 57) || (byte >= 65 && byte <= 70) || (byte >= 97 && byte <= 102))) throw new Error('invalid history unicode escape');
            escape--;
          }
          if (keptEscape) put(byte);
        } else if (byte === 34) {
          string = false;
          put(byte);
        } else {
          if (byte < 32) throw new Error('invalid history string');
          const keep = count++ < 4096;
          if (keep) put(byte); else elided = true;
          if (byte === 92) { escape = -1; keptEscape = keep; }
        }
      }
    },
    finish() {
      if (string || escape) throw new Error('incomplete history string');
      const event = JSON.parse(Buffer.from(bytes).toString('utf8'));
      if (!event || typeof event.type !== 'string') throw new Error('invalid history event');
      if (!elided || BACKGROUND.has(event.type)) throw new Error('background history record exceeds its read budget');
    },
  };
}

function backgroundEvidence(deadline) {
  const starts = new Map();
  let records = [], serial = 0;
  const owed = (record, later = []) => {
    if (Date.now() >= deadline) throw new Error('history evidence exceeded its time budget');
    // Unique internal names let Shepherd identify the still-open records without
    // reproducing its shell/agent completion rules.
    const state = loopState([...record.tagged, ...later, ...TURN_ENDED]);
    return state.working && state.why?.startsWith('waiting on ') && state.why.slice(11).split(', ').includes(record.name);
  };
  const settle = (later) => { records = records.filter((r) => owed(r, later)); };
  const add = (record) => {
    settle(record.tagged);
    if (!owed(record)) return;
    if (record.start) {
      const result = record.complete.data?.result;
      const text = typeof result === 'string' ? result : result?.content != null ? String(result.content) : JSON.stringify(result ?? '');
      const ids = new Set([record.start.data?.arguments?.shellId, ...[...text.matchAll(/shellId:\s*([^\s>"\\]+)/g)].map((m) => m[1])].filter((id) => id != null));
      const id = [...ids].find((id) => !owed(record, [JSON.stringify({ type: 'system.notification', data: { kind: { shellId: id } } })]));
      if (id == null) throw new Error('open shell identity could not be established');
      const complete = JSON.stringify({ type: record.complete.type, data: { toolCallId: record.complete.data?.toolCallId, result: `shellId: ${id}` } });
      record.raw[1] = complete;
      record.tagged[1] = complete;
    }
    records.push(record);
  };
  return {
    observe(event, text) {
      const d = event.data || {};
      if (event.type === 'session.shutdown' || event.type === 'session.start' || event.type === 'session.resume') {
        records = [];
        if (event.type === 'session.shutdown') starts.clear();
      } else if (event.type === 'tool.execution_start') {
        const args = d.arguments || {};
        const start = { type: event.type, data: { toolCallId: d.toolCallId, toolName: d.toolName, arguments: { mode: args.mode, shellId: args.shellId, description: String(args.description || 'shell').slice(0, 160) } } };
        starts.set(d.toolCallId, { event: start, text: JSON.stringify(start) });
      } else if (event.type === 'tool.execution_complete') {
        const start = starts.get(d.toolCallId);
        starts.delete(d.toolCallId);
        if (start) {
          const token = `history-${++serial}`;
          const tagged = { ...start.event, data: { ...start.event.data, arguments: { ...start.event.data?.arguments, description: token } } };
          add({ name: `shell "${token}"`, raw: [start.text, text], tagged: [JSON.stringify(tagged), text], start: start.event, complete: event });
        }
      } else if (event.type === 'subagent.started') {
        const token = `history-${++serial}`;
        const start = { type: event.type, agentId: event.agentId, data: { toolCallId: d.toolCallId, executionMode: d.executionMode, agentDisplayName: String(d.agentDisplayName || d.agentName || 'agent').slice(0, 160) } };
        const tagged = { ...start, data: { ...start.data, agentDisplayName: token } };
        add({ name: `background agent ${token}`, raw: [JSON.stringify(start)], tagged: [JSON.stringify(tagged)] });
      } else {
        settle([text]);
      }
      const bytes = [...starts.values()].reduce((n, r) => n + Buffer.byteLength(r.text), 0)
        + records.reduce((n, r) => n + r.raw.reduce((sum, l) => sum + Buffer.byteLength(l), 0), 0);
      if (bytes > TAIL) throw new Error('open background history evidence exceeds its budget');
    },
    lines: () => [...records.flatMap((r) => r.raw), ...[...starts.values()].map((r) => r.text)],
  };
}

// Keep the ordinary tail, but retain background lifecycle evidence from before it too.
export async function readHistoryEvidence(file, compressed = false, timeoutMs = 10000) {
  const before = fs.statSync(file);
  if (!before.isFile()) throw new Error('history is not a regular file');
  const deadline = Date.now() + timeoutMs, tail = [], background = backgroundEvidence(deadline);
  let tailBytes = 0, total = 0, carry = Buffer.alloc(0), large = null;
  const line = (buf) => {
    if (Date.now() >= deadline) throw new Error('history evidence exceeded its time budget');
    if (!buf.length) return;
    const text = buf.toString('utf8');
    const event = JSON.parse(text);
    if (!event || typeof event.type !== 'string') throw new Error('invalid history event');
    if (BACKGROUND.has(event.type)) background.observe(event, text);
  };
  const sink = new Writable({
    write(chunk, _encoding, done) {
      try {
        total += chunk.length;
        if (Date.now() >= deadline) throw new Error('history evidence exceeded its time budget');
        tail.push(chunk);
        tailBytes += chunk.length;
        while (tail.length > 1 && tailBytes - tail[0].length >= TAIL) tailBytes -= tail.shift().length;
        const buf = Buffer.concat([carry, chunk]);
        let start = 0, end;
        while ((end = buf.indexOf(10, start)) !== -1) {
          const part = buf.subarray(start, end);
          if (large || part.length > TAIL) {
            large ||= largeRecord();
            large.write(part);
            large.finish();
            large = null;
          } else line(part);
          start = end + 1;
        }
        const rest = buf.subarray(start);
        if (large) { large.write(rest); carry = Buffer.alloc(0); }
        else if (rest.length > TAIL) { large = largeRecord(); large.write(rest); carry = Buffer.alloc(0); }
        else carry = Buffer.from(rest);
        done();
      } catch (error) { done(error); }
    },
  });
  const src = fs.createReadStream(file);
  const streams = compressed ? [src, zlib.createGunzip(), sink] : [src, sink];
  await pipeline(...streams, { signal: AbortSignal.timeout(Math.max(1, Math.ceil(timeoutMs))) });
  if (large) large.finish(); else line(carry);
  const after = fs.statSync(file);
  const changed = ['dev', 'ino', 'size', 'mtimeMs'].filter((key) => before[key] !== after[key]);
  if (changed.length) throw new Error(`history changed during the read (${changed.join(', ')})`);
  let buf = Buffer.concat(tail, tailBytes);
  const trimmed = total > TAIL;
  if (trimmed) buf = buf.subarray(buf.length - TAIL);
  const lines = buf.toString('utf8').split('\n');
  return { lines: trimmed ? lines.slice(1) : lines, backgroundLines: background.lines() };
}
