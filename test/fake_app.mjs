// A pretend GitHub Copilot app for tests and rehearsals: a state folder (database, session histories, socket port and
// token) and a local WebSocket server that answers like the app: a hello, then session_message_sent for send_message,
// and a new turn in that session's history. Standalone: node test/fake_app.mjs <home> [--drop <id>]
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

export const haveSqlite = () => spawnSync('/usr/bin/sqlite3', ['-version']).status === 0;

const ev = (type, data = {}, at = Date.now()) => JSON.stringify({ type, data, id: `${type}-${at}`, timestamp: new Date(at).toISOString() });

// sessions: [{ id, title, mode, running, interrupted, loc, archived, ageMs (how long ago its history began), events: [[type, data]...] }]
export function makeHome(home, sessions, now = Date.now) {
  fs.mkdirSync(path.join(home, 'run'), { recursive: true });
  const file = path.join(home, 'data.db');
  fs.rmSync(file, { force: true });
  const db = new DatabaseSync(file);
  try {
    db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, mode TEXT, is_running INTEGER, was_interrupted INTEGER, execution_location TEXT, archived_at TEXT, model TEXT, reasoning_effort TEXT, context_tier TEXT);
      CREATE TABLE workspaces (id TEXT, session_id TEXT, archived_at TEXT);`);
    const insert = db.prepare('INSERT INTO sessions (id, title, mode, is_running, was_interrupted, execution_location, archived_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
    for (const s of sessions) insert.run(s.id, s.title || s.id, s.mode || null, s.running ? 1 : 0, s.interrupted ? 1 : 0, s.loc || 'local', s.archived ? '2026-11-01' : null);
  } finally { db.close(); }
  for (const s of sessions) {
    const d = path.join(home, 'session-state', s.id);
    fs.mkdirSync(d, { recursive: true });
    const at = now(), t0 = at - (s.ageMs || 600000);
    const history = path.join(d, 'events.jsonl');
    fs.writeFileSync(history, (s.events || []).map(([type, data], i) => ev(type, data, t0 + i * 1000)).join('\n') + '\n');
    if (now !== Date.now) fs.utimesSync(history, at / 1000, at / 1000);
  }
}

export const MID_TURN = [['user.message'], ['assistant.turn_start']];
export const FINISHED = [...MID_TURN, ['session.task_complete'], ['assistant.turn_end']];
export const DONE = [['user.message'], ['assistant.turn_start'], ['assistant.message', { toolRequests: [] }], ['assistant.turn_end']];

function frame(text) {
  const b = Buffer.from(text);
  const head = b.length < 126 ? Buffer.from([0x81, b.length]) : Buffer.from([0x81, 126, b.length >> 8, b.length & 255]);
  return Buffer.concat([head, b]);
}

function* frames(buf) {
  let i = 0;
  while (i + 2 <= buf.length) {
    let len = buf[i + 1] & 127; let o = i + 2;
    if (len === 126) { len = buf.readUInt16BE(o); o += 2; }
    const masked = buf[i + 1] & 128; const mask = masked ? buf.subarray(o, o + 4) : null; if (masked) o += 4;
    if (o + len > buf.length) return;
    const p = Buffer.from(buf.subarray(o, o + len));
    if (mask) for (let k = 0; k < p.length; k++) p[k] ^= mask[k % 4];
    if ((buf[i] & 15) === 1) yield p.toString('utf8');
    i = o + len;
  }
}

// drop: session ids that get the message accepted but never take a turn; refuse: ids the app answers with an error.
// react: (id, prompt, append) => void, to play a session's side of a conversation (append writes one history event).
export function startApp(home, { drop = [], refuse = [], token = 'tok', react = null, hung = false, now = Date.now } = {}) {
  const received = [];
  // Run Shepherd's actual queries in process. A simulated relaunch can replace data.db between reads.
  const sql = async (query) => {
    const db = new DatabaseSync(path.join(home, 'data.db'), { readOnly: true, timeout: 3000 });
    try { return db.prepare(query).all().map((row) => ({ ...row })); } finally { db.close(); }
  };
  // hung: the server takes the connection and never speaks, as the real app's did when its window froze.
  const mode = { hung };
  const server = http.createServer();
  const open = new Set();
  const turns = new Set();
  server.on('upgrade', (req, socket) => {
    const url = new URL(req.url, 'http://x');
    if (url.searchParams.get('token') !== token) { socket.destroy(); return; }
    const key = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    open.add(socket); socket.on('close', () => open.delete(socket));
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${key}\r\n\r\n`);
    if (!mode.hung) socket.write(frame(JSON.stringify({ type: 'server_hello' })));
    socket.on('data', (buf) => {
      for (const t of frames(buf)) {
        const m = JSON.parse(t);
        if (m.type !== 'send_message') continue;
        received.push({ id: m.session_id, prompt: m.prompt, at: now() });
        if (refuse.includes(m.session_id)) { socket.write(frame(JSON.stringify({ type: 'error', request_id: m.request_id, message: `session ${m.session_id} is archived` }))); continue; }
        const f = path.join(home, 'session-state', m.session_id, 'events.jsonl');
        const append = (type, data) => {
          const at = now();
          fs.appendFileSync(f, `${ev(type, data, at)}\n`);
          // The quiet window uses the file's mtime. Wall time can be days ahead of a replay.
          if (now !== Date.now) fs.utimesSync(f, at / 1000, at / 1000);
        };
        append('user.message', { content: m.prompt });
        if (react) react(m.session_id, m.prompt, append);
        if (!drop.includes(m.session_id)) {
          const timer = setTimeout(() => { turns.delete(timer); append('assistant.turn_start'); }, 30);
          turns.add(timer);
        }
        socket.write(frame(JSON.stringify({ type: 'session_message_sent', request_id: m.request_id, session_id: m.session_id })));
      }
    });
    socket.on('error', () => {});
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    fs.writeFileSync(path.join(home, 'run', 'ws.port'), String(server.address().port));
    fs.writeFileSync(path.join(home, 'run', 'ws.token'), token);
    const close = () => new Promise((r) => {
      for (const timer of turns) clearTimeout(timer);
      for (const x of open) x.destroy();
      server.close(r);
    });
    resolve({ received, sql, port: server.address().port, setHung: (v) => { mode.hung = v; }, close });
  }));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const home = process.argv[2];
  const drop = process.argv.includes('--drop') ? [process.argv[process.argv.indexOf('--drop') + 1]] : [];
  if (!fs.existsSync(path.join(home, 'data.db'))) makeHome(home, [
    { id: 'aaaaaaaa-0000-4000-8000-000000000001', title: 'busy one', mode: 'autopilot', running: true, events: MID_TURN },
    { id: 'bbbbbbbb-0000-4000-8000-000000000002', title: 'idle two', events: DONE },
    { id: 'cccccccc-0000-4000-8000-000000000003', title: 'busy three', mode: 'interactive', events: MID_TURN },
  ]);
  const app = await startApp(home, { drop });
  console.log(`fake app on ${app.port}, home ${home}`);
  setInterval(() => {}, 1 << 30);
}
