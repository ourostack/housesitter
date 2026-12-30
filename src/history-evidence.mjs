import fs from 'node:fs';
import zlib from 'node:zlib';
import { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { TAIL_BYTES as TAIL } from '@ouro.bot/shepherd';
import { backgroundOf } from './restart-guards.mjs';

const BACKGROUND = new Set([
  'session.start', 'session.resume', 'session.shutdown',
  'tool.execution_start', 'tool.execution_complete', 'system.notification',
  'subagent.started', 'subagent.completed', 'subagent.failed',
]);

// Keep the ends of long strings (a shell reports its status last). Validate all
// escapes and the surrounding JSON, even when collapsing large arrays of output.
function largeRecord(background) {
  const bytes = [], containers = [];
  const footerBytes = background.footerBytes();
  let string = false, escape = 0, keptEscape = false, count = 0, elided = false;
  let previous = [], suffix = [];
  const put = (byte) => { bytes.push(byte); if (bytes.length > TAIL) throw new Error('history structure exceeds its read budget'); };
  return {
    write(buf) {
      for (const byte of buf) {
        if (!string) {
          if (byte === 34) { string = true; count = 0; }
          const array = containers.at(-1);
          if (array != null && (byte === 44 || byte === 93) && bytes.length - array > 65536) {
            // At an element boundary a complete prefix can be checked independently.
            const prefix = JSON.parse(`${Buffer.from(bytes.slice(array)).toString('utf8')}]`);
            bytes.length = array + 1;
            if (prefix.length) put(48);
            elided = true;
          }
          if (byte === 91 || byte === 123) containers.push(byte === 91 ? bytes.length : null);
          if (byte === 93 || byte === 125) containers.pop();
          put(byte);
        } else if (escape) {
          if (escape === -1) {
            if (![34, 92, 47, 98, 102, 110, 114, 116, 117].includes(byte)) throw new Error('invalid history string escape');
            escape = byte === 117 ? 4 : 0;
          } else {
            if (!((byte >= 48 && byte <= 57) || (byte >= 65 && byte <= 70) || (byte >= 97 && byte <= 102))) throw new Error('invalid history unicode escape');
            escape--;
          }
          if (keptEscape) put(byte); else suffix.push(byte);
        } else if (byte === 34) {
          string = false;
          if (suffix.length) {
            put(32);
            for (const b of previous) put(b);
            for (const b of suffix) put(b);
            previous = []; suffix = [];
          }
          put(byte);
        } else {
          if (byte < 32) throw new Error('invalid history string');
          const keep = count++ < 256;
          if (keep) put(byte);
          else {
            elided = true;
            if (suffix.length >= footerBytes) { previous = suffix; suffix = []; }
            suffix.push(byte);
          }
          if (byte === 92) { escape = -1; keptEscape = keep; }
        }
      }
    },
    finish() {
      if (string || escape) throw new Error('incomplete history string');
      const event = JSON.parse(Buffer.from(bytes).toString('utf8'));
      if (!event || typeof event.type !== 'string') throw new Error('invalid history event');
      if (event.type === 'tool.execution_complete') {
        const id = event.data?.toolCallId;
        if (typeof id !== 'string' || Buffer.byteLength(id) >= 256) throw new Error('incomplete history tool identity');
        background.observe(event, null);
        return;
      }
      if (!elided || BACKGROUND.has(event.type)) throw new Error('background history record exceeds its read budget');
    },
  };
}

const resultText = (result) => typeof result === 'string' ? result : result?.content != null ? String(result.content) : JSON.stringify(result ?? '');

function backgroundEvidence(deadline) {
  const starts = new Map();
  let records = [], serial = 0;
  const owed = (record, later = []) => {
    if (Date.now() >= deadline) throw new Error('history evidence exceeded its time budget');
    // Unique internal names let Shepherd identify the still-open records without
    // reproducing its shell/agent completion rules.
    return backgroundOf([...record.lines, ...later]).includes(record.name);
  };
  const settle = (later) => { records = records.filter((r) => owed(r, later)); };
  const add = (record, start, result) => {
    const open = owed(record);
    if (open && start) {
      const text = resultText(result);
      const ids = [start.data.arguments.shellId, text.match(/shellId:\s*([^\s>"\\]+)/)?.[1]];
      const id = ids.find((id) => id != null && !owed(record, [JSON.stringify({ type: 'system.notification', data: { kind: { shellId: id } } })]));
      if (id == null) throw new Error('open shell identity could not be established');
      // The argument preserves IDs containing spaces. Keep no reference to the original result.
      start.data.arguments.shellId = String(id);
      record.lines = [JSON.stringify(start), JSON.stringify({ type: 'tool.execution_complete', data: { toolCallId: start.data.toolCallId } })];
    }
    settle(record.lines);
    if (open) records.push(record);
  };
  return {
    footerBytes() {
      // A JSON escape can take six bytes per code unit of the echoed ID.
      let length = 0;
      for (const line of starts.values()) {
        const { toolName, arguments: args } = JSON.parse(line).data;
        if (toolName === 'read_bash') length = Math.max(length, String(args.shellId ?? '').length);
      }
      return Math.min(TAIL, 256 + 6 * length);
    },
    observe(event, text) {
      const d = event.data || {};
      if (event.type === 'session.shutdown' || event.type === 'session.start' || event.type === 'session.resume') {
        records = [];
        if (event.type === 'session.shutdown') starts.clear();
      } else if (event.type === 'tool.execution_start') {
        const args = d.arguments || {};
        if (d.toolName === 'read_bash' || d.toolName === 'stop_bash' || (d.toolName === 'bash' && args.mode === 'async')) {
          const start = { type: event.type, data: { toolCallId: d.toolCallId, toolName: d.toolName, arguments: { mode: args.mode, shellId: args.shellId, description: `history-${++serial}` } } };
          starts.set(d.toolCallId, JSON.stringify(start));
        } else starts.delete(d.toolCallId);
      } else if (event.type === 'tool.execution_complete') {
        const line = starts.get(d.toolCallId);
        starts.delete(d.toolCallId);
        if (line) {
          const start = JSON.parse(line);
          if (!text && start.data.toolName === 'bash') throw new Error('incomplete shell launch result');
          if (start.data.toolName === 'read_bash') {
            // A diagnostic in stdout such as "file not found" says nothing about the shell.
            const out = resultText(d.result).trimEnd();
            const status = out.slice(out.lastIndexOf('\n') + 1).trim();
            const id = start.data.arguments.shellId;
            const report = [`<shellId: ${id} `, `shellId: ${id} `, `Shell ${id} `].find((prefix) => status.startsWith(prefix));
            const terminal = /^(?:completed with exit code -?\d+|has completed|no (?:such )?shell|(?:was )?(?:not found|stopped))[.>]?$/i.test(report ? status.slice(report.length) : status) ||
              status === `No such shell: ${id}`;
            text = JSON.stringify({ type: event.type, data: { toolCallId: d.toolCallId, result: terminal ? status : '' } });
          }
          add({ name: `shell "${start.data.arguments.description}"`, lines: [line, text ?? JSON.stringify(event)] }, start, d.result);
        }
      } else if (event.type === 'subagent.started') {
        const token = `history-${++serial}`;
        const start = { type: event.type, agentId: event.agentId, data: { toolCallId: d.toolCallId, executionMode: d.executionMode, agentDisplayName: token } };
        add({ name: `background agent ${token}`, lines: [JSON.stringify(start)] });
      } else {
        settle([text]);
      }
      const bytes = [...starts.values()].reduce((n, line) => n + Buffer.byteLength(line), 0)
        + records.reduce((n, r) => n + r.lines.reduce((sum, l) => sum + Buffer.byteLength(l), 0), 0);
      if (bytes > TAIL) throw new Error('open background history evidence exceeds its budget');
    },
    lines: () => records.flatMap((r) => r.lines),
  };
}

// Keep the ordinary tail, but retain background lifecycle evidence from before it too.
export async function readHistoryEvidence(file, compressed = false, timeoutMs = 10000) {
  const before = fs.statSync(file);
  if (!before.isFile()) throw new Error('history is not a regular file');
  const deadline = Date.now() + timeoutMs, tail = [], background = backgroundEvidence(deadline);
  const utf8 = new TextDecoder('utf-8', { fatal: true });
  let tailBytes = 0, total = 0, carry = [], pending = 0, large = null;
  const line = (buf) => {
    if (Date.now() >= deadline) throw new Error('history evidence exceeded its time budget');
    if (!buf.length) return;
    const text = buf.toString('utf8');
    const event = JSON.parse(text);
    if (!event || typeof event.type !== 'string') throw new Error('invalid history event');
    if (buf.length > TAIL && event.type === 'tool.execution_start') throw new Error('background history record exceeds its read budget');
    if (BACKGROUND.has(event.type)) background.observe(event, text);
  };
  const fragment = (part, end) => {
    pending += part.length;
    // As in Shepherd's history reader, parse individual records up to 8 MiB intact.
    if (!large && pending > 8 * 1024 * 1024) {
      large = largeRecord(background);
      for (const chunk of carry) large.write(chunk);
      carry = [];
    }
    if (large) large.write(part);
    else if (part.length) carry.push(part);
    if (!end) return;
    if (large) large.finish();
    else line(carry.length === 1 ? carry[0] : Buffer.concat(carry, pending));
    large = null;
    carry = [];
    pending = 0;
  };
  const sink = new Writable({
    write(chunk, _encoding, done) {
      try {
        total += chunk.length;
        if (Date.now() >= deadline) throw new Error('history evidence exceeded its time budget');
        utf8.decode(chunk, { stream: true });
        tail.push(chunk);
        tailBytes += chunk.length;
        while (tail.length > 1 && tailBytes - tail[0].length >= TAIL) tailBytes -= tail.shift().length;
        let start = 0, end;
        while ((end = chunk.indexOf(10, start)) !== -1) {
          fragment(chunk.subarray(start, end), true);
          start = end + 1;
        }
        fragment(chunk.subarray(start), false);
        done();
      } catch (error) { done(error); }
    },
  });
  const src = fs.createReadStream(file);
  const streams = compressed ? [src, zlib.createGunzip(), sink] : [src, sink];
  await pipeline(...streams, { signal: AbortSignal.timeout(Math.max(1, Math.ceil(timeoutMs))) });
  utf8.decode();
  fragment(Buffer.alloc(0), true);
  const after = fs.statSync(file);
  const changed = ['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs'].filter((key) => before[key] !== after[key]);
  if (changed.length) throw new Error(`history changed during the read (${changed.join(', ')})`);
  let buf = Buffer.concat(tail, tailBytes);
  const trimmed = total > TAIL;
  if (trimmed) buf = buf.subarray(buf.length - TAIL);
  const lines = buf.toString('utf8').split('\n');
  return { lines: trimmed ? lines.slice(1) : lines, backgroundLines: background.lines() };
}
