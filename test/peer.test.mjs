// The peer link's Mac end (src/peer.mjs and `housesitter peer`), against a local stand-in for GitHub's gist API.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { peer, stamp, fileTime, O_TO_H, H_TO_O, OWNER } from '../src/peer.mjs';
import { ghCliToken } from '../src/outbox.mjs';
import { peerWatch } from '../src/peer-watch.mjs';
import { startTurn } from '../src/recovery.mjs';

const BIN = fileURLToPath(new URL('../bin/housesitter.mjs', import.meta.url));
const scratchRoot = process.env.TMPDIR; // the sandbox setup.mjs removes

async function fakeGists(gists) {
  const requests = [];
  const truncate = new Set();
  const fail = []; // GitHub's answers to the next writes, like { status: 403, headers: { 'Retry-After': '120' }, message }
  const etag = (id) => `"${crypto.createHash('sha1').update(JSON.stringify(gists[id])).digest('hex')}"`;
  const server = http.createServer((req, res) => {
    let data = '';
    req.on('data', (d) => { data += d; });
    req.on('end', () => {
      const body = data ? JSON.parse(data) : null;
      requests.push({ method: req.method, url: req.url, auth: req.headers.authorization, etag: req.headers['if-none-match'], ua: req.headers['user-agent'], body });
      const [kind, id, file] = req.url.split('/').filter(Boolean);
      const send = (code, obj, headers = {}) => { res.writeHead(code, { 'Content-Type': 'application/json', ...headers }); res.end(obj === undefined ? '' : typeof obj === 'string' ? obj : JSON.stringify(obj)); };
      if (kind === 'raw') return send(200, gists[id][file]);
      if (kind !== 'gists' || !gists[id]) return send(404, { message: 'Not Found' });
      if (req.method === 'PATCH') {
        const f = fail.shift();
        if (f && !f.afterWrite) return send(f.status, { message: f.message }, f.headers || {});
        for (const [n, f] of Object.entries(body.files)) { if (f === null) delete gists[id][n]; else gists[id][n] = f.content; }
        if (f) return send(f.status, { message: f.message }, f.headers || {});
        return send(200, { id }, { ETag: etag(id) });
      }
      if (req.headers['if-none-match'] === etag(id)) return send(304, undefined, { ETag: etag(id) });
      const files = Object.fromEntries(Object.entries(gists[id]).map(([n, c]) => [n, truncate.has(n)
        ? { filename: n, content: c.slice(0, 10), truncated: true, raw_url: `http://127.0.0.1:${server.address().port}/raw/${id}/${n}` }
        : { filename: n, content: c, truncated: false }]));
      send(200, { id, files }, { ETag: etag(id) });
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, requests, truncate, fail, close: () => new Promise((r) => server.close(r)) };
}

const setup = async (extraEnv = {}) => {
  const gists = { [O_TO_H]: {}, [H_TO_O]: {} };
  const gh = await fakeGists(gists);
  const dir = fs.mkdtempSync(path.join(scratchRoot, 'peer-'));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ macs: { studio: {} } }));
  const env = { HOUSESITTER_GITHUB_API: gh.url, GH_TOKEN: 'test-token', ...extraEnv };
  const time = { now: Date.parse('2026-11-09T12:00:00Z') };
  const make = () => peer({ dir, env, from: 'ouroboros@mini', clock: () => time.now });
  const patches = () => gh.requests.filter((q) => q.method === 'PATCH');
  const queue = () => { try { return fs.readdirSync(path.join(dir, 'peer-outbox')).filter((n) => n.endsWith('.json')).sort().map((file) => ({ file, msg: JSON.parse(fs.readFileSync(path.join(dir, 'peer-outbox', file), 'utf8')) })); } catch { return []; } };
  const log = () => fs.readFileSync(path.join(dir, 'peer-log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  return { gists, gh, dir, env, time, make, patches, queue, log, p: make() };
};

test('the original own-trust peer turn returns its final answer, or intentionally stays silent', async (t) => {
  const { gists, gh, dir, time, make, patches } = await setup();
  t.after(() => gh.close());
  const receipts = new Set(), turns = [];
  const reply = (id, text) => {
    gists[H_TO_O][`${stamp(time.now)}-${id}.json`] = JSON.stringify({ id, at: new Date(time.now).toISOString(), text });
  };
  const watch = () => peerWatch({
    p: make(), dir, home: dir, agent: 'ada', ouro: '/bin/ouro', bin: 'hs', clock: () => time.now,
    probe: async () => true, has: (key) => receipts.has(key),
    exec: async () => ({ code: 1, stderr: 'ada runs on ouro-v2' }),
    turn: (opts) => startTurn({ ...opts, spawn: (_, argv, { stdio }) => {
      const key = argv[argv.indexOf('--inbound-key') + 1];
      receipts.add(key);
      turns.push(argv);
      const child = Object.assign(new EventEmitter(), { unref() {} });
      const text = turns.length === 1 ? 'NO_REPLY is the marker. The fixture is ready.' : 'no_reply';
      fs.writeSync(stdio[1], JSON.stringify({ ax: 'outcome/1', state: 'done', data: { status: 'completed', text } }));
      queueMicrotask(() => child.emit('exit', 0));
      return child;
    } }),
  });

  reply('000000a1', 'Is the fixture ready?');
  await watch().tick();
  const answers = () => Object.values(gists[O_TO_H]).map(JSON.parse);
  assert.deepEqual(answers().map(({ re, text }) => [re, text]), [['000000a1', 'NO_REPLY is the marker. The fixture is ready.']]);
  assert.equal(turns.length, 1, 'no later turn passes the answer on');
  assert.equal(turns[0].includes('--trust'), false, 'Ouro still decides trust exactly as before');
  const prompt = turns[0][turns[0].indexOf('--message') + 1];
  assert.match(prompt, /final answer.*reply.*NO_REPLY/s);
  assert.doesNotMatch(prompt, /peer send/);

  reply('000000a2', 'Thanks, no answer needed.');
  await watch().tick();
  await watch().tick();
  assert.equal(turns.length, 2);
  assert.equal(patches().length, 1, 'neither silence nor another tick sends a reply');
});

test('a late keyed peer answer survives watcher restart and reuses its file after an interrupted send', async (t) => {
  const { gists, gh, dir, time, make, patches } = await setup();
  t.after(() => gh.close());
  gists[H_TO_O]['20261109T120000Z-000000a1.json'] = JSON.stringify({ id: 'a1', at: new Date(time.now).toISOString(), text: 'Is it ready?' });
  fs.writeFileSync(path.join(dir, 'peer-watch.json'), JSON.stringify({ waking: [{ session: 'cli', ids: ['a1'] }] }));
  const attempts = [];
  let accepted = false, lost = true;
  const watch = () => {
    const p = make(), send = p.send;
    p.send = async (...args) => {
      const sent = await send(...args);
      if (lost) { lost = false; throw new Error('watcher stopped just after sending'); }
      return sent;
    };
    return peerWatch({
      p, dir, home: dir, agent: 'ada', ouro: '/bin/ouro', bin: 'hs', clock: () => time.now,
      probe: async () => true, has: () => accepted, exec: async () => ({ code: 1, stderr: 'ada runs on ouro-v2' }),
      turn: async ({ inboundKey, replyFile, session }) => {
        attempts.push({ inboundKey, replyFile, session });
        if (attempts.length === 2) {
          accepted = true;
          fs.writeFileSync(replyFile, JSON.stringify({ ax: 'outcome/1', state: 'done', data: { status: 'duplicate', text: 'already handled' } }));
        }
        return { code: 0 };
      },
    });
  };
  await watch().tick();
  time.now += 60e3;
  await watch().tick();
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0].inboundKey, attempts[1].inboundKey);
  assert.match(attempts[0].session, /^peer-[0-9a-f]{64}$/, 'a retry after upgrading cannot join an unrelated CLI turn');
  assert.equal(attempts[0].session, attempts[1].session);
  assert.equal(patches().length, 0, 'a duplicate receipt is not a reply');
  fs.writeFileSync(attempts[0].replyFile, JSON.stringify({ ax: 'outcome/1', state: 'done', data: { status: 'completed', text: 'Yes, it is ready.' } }));
  const readFile = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (file === attempts[1].replyFile) throw Object.assign(new Error('synthetic read fault'), { code: 'EIO' });
    return readFile(file, ...args);
  });
  await assert.rejects(watch().tick(), /stopped just after sending/);
  time.now += 30e3;
  await watch().tick();
  await watch().tick();
  assert.match(readFile(path.join(dir, 'peer-watch.log'), 'utf8'), /could not read peer turn result for a1 \(EIO\)/);
  assert.equal(attempts.length, 2, 'retrying the send never starts a new turn');
  assert.equal(patches().length, 2, 'the interrupted write was retried once');
  assert.deepEqual(patches()[0].body, patches()[1].body, 'both writes refer to the identical gist file and message');
  assert.deepEqual(Object.values(gists[O_TO_H]).map((s) => JSON.parse(s).text), ['Yes, it is ready.']);
});

test('a peer turn that outlives its client, or pauses for approval, still answers once', async (t) => {
  const { gists, gh, dir, time, make, patches } = await setup();
  t.after(() => gh.close());
  const { DatabaseSync } = await import('node:sqlite');
  const state = path.join(dir, 'AgentBundles', 'ada.ouro', 'state');
  fs.mkdirSync(state, { recursive: true });
  const db = new DatabaseSync(path.join(state, 'ouro.db'));
  t.after(() => db.close());
  db.exec(`create table inbound_journal (seq integer primary key, idempotency_key text); create table turn_attempts (inbound_key text, status text, last_error text);
    create table control_flags (name text, value integer); create table approvals (session_id text); create table runtime_blobs (key text primary key, body text)`);
  const turns = [], shown = [];
  let saved;
  const watch = () => peerWatch({
    p: make(), dir, home: dir, agent: 'ada', ouro: '/bin/ouro', bin: 'hs', clock: () => time.now, probe: async () => true,
    exec: async (file, argv) => { shown.push(argv[argv.indexOf('--show') + 1]); return { code: 0, stdout: JSON.stringify({ data: { messages: Array.isArray(saved) ? saved : [{ index: 0, role: 'assistant', ...saved }] } }) }; },
    turn: async ({ inboundKey: key, session }) => {
      turns.push({ key, session });
      db.prepare('insert into inbound_journal (idempotency_key) values (?)').run(key);
      db.prepare("insert into turn_attempts values (?, 'running', null)").run(key);
      return { code: 0 };
    },
  });
  const ask = async (id) => {
    gists[H_TO_O][`${stamp(time.now)}-${id}.json`] = JSON.stringify({ id, at: new Date(time.now).toISOString(), text: `Question ${id}?` });
    await watch().tick();
    return turns.at(-1);
  };
  const status = (key, s) => db.prepare('update turn_attempts set status = ? where inbound_key = ?').run(s, key);
  const history = (session, ...content) => db.prepare('insert or replace into runtime_blobs values (?, ?)')
    .run(`session_history:${session}`, JSON.stringify([{ role: 'user', content: [] }, { role: 'assistant', content }]));
  const answers = () => Object.values(gists[O_TO_H]).map((s) => JSON.parse(s)).map(({ re, text }) => [re, text]);
  const log = () => fs.readFileSync(path.join(dir, 'peer-watch.log'), 'utf8');

  const cut = await ask('000000b1');
  history(cut.session, { type: 'text', text: 'Looking.' });
  await watch().tick();
  assert.deepEqual(answers(), [], 'text saved while the turn still runs is not its answer');
  saved = { text: 'It is ready.', clipped: false };
  status(cut.key, 'completed');
  await watch().tick();
  assert.deepEqual(answers(), [], 'a client still there gets one more pass to write the whole answer');
  await watch().tick();
  await watch().tick();
  assert.deepEqual(answers(), [['000000b1', 'It is ready.']]);
  assert.deepEqual(shown, [cut.session]);

  const paused = await ask('000000b2');
  status(paused.key, 'completed');
  history(paused.session, { type: 'text', text: 'I need to restart it.' }, { type: 'tool_use', id: 'x', name: 'restart', input: {} });
  db.prepare('insert into approvals values (?)').run(paused.session);
  await watch().tick();
  await watch().tick();
  assert.equal(log().match(/000000b2 waits for an approval/g).length, 1);
  db.exec('delete from approvals');
  await watch().tick();
  assert.equal(patches().length, 1, 'an approved call that is still running is not an answer');
  history(paused.session, { type: 'text', text: 'Restarted.' });
  saved = { text: 'Restarted.', clipped: true };
  await watch().tick();
  await watch().tick();
  assert.deepEqual(answers()[1], ['000000b2', `Restarted.\n\n(Parts of this answer are cut; the whole of it is in ada's session ${paused.session}.)`]);

  const quiet = await ask('000000b3');
  status(quiet.key, 'completed');
  db.prepare('insert or replace into runtime_blobs values (?, ?)').run(`session_history:${quiet.session}`, JSON.stringify([
    { role: 'user', content: [] }, { role: 'assistant', content: [{ type: 'tool_use', id: 'rest_1', name: 'rest', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'rest_1', content: 'rested' }] }]));
  await watch().tick();
  status((await ask('000000b4')).key, 'abandoned');
  await watch().tick();
  assert.match(log(), /no peer reply needed for 000000b3/);
  assert.match(log(), /peer turn for 000000b4 was abandoned/);
  assert.equal(patches().length, 2);

  const go = (index, text = '[harness: cut off] Your reply was cut off at the output token limit. Continue exactly where it stopped.') => ({ index, role: 'user', text, clipped: false });
  const piece = (index, text) => ({ index, role: 'assistant', text, clipped: false });
  const split = async (id, messages) => {
    const turn = await ask(id);
    status(turn.key, 'completed');
    history(turn.session, { type: 'text', text: messages.at(-1).text });
    saved = messages;
    await watch().tick();
    await watch().tick();
    return answers().find(([re]) => re === id)?.[1];
  };
  assert.equal(await split('000000b5', [piece(1, 'Checking.'), go(2, 'a tool result'), piece(3, 'Book'), go(4), go(5, '[harness: cut off] Your last step used its whole output token limit on thinking.'), piece(6, 'ed.')]), 'Booked.');
  assert.equal(await split('000000b6', [go(0, 'the question'), piece(1, 'All of it.'), go(2), piece(3, 'NO_REPLY')]), 'All of it.', 'a last piece that added nothing is not silence');
  assert.match(await split('000000b7', [go(5), piece(6, 'the end.')]), /^the end\.\n\n\(Parts of this answer are cut/);
  assert.equal(turns.length, 7, 'no answer took a second turn');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'peer-watch.json'), 'utf8')).replies, {});
});

const nativeOuro = process.env.PEER_PROOF_OURO;
const installed = process.env.PEER_PROOF_PACKAGE;
const proofModule = (name) => installed ? import(pathToFileURL(path.join(installed, 'src', `${name}.mjs`))) : import(`../src/${name}.mjs`);

test('native peer proof: the original own-trust turn answers over the link once', { skip: !nativeOuro, timeout: 60000 }, async (t) => {
  const { peer: installedPeer } = await proofModule('peer');
  const { peerWatch: installedWatch } = await proofModule('peer-watch');
  const { startTurn: installedTurn } = await proofModule('recovery');
  const { hasIt } = await proofModule('check-in');
  const { DatabaseSync } = await import('node:sqlite');
  const home = fs.mkdtempSync(path.join(scratchRoot, 'native-'));
  const bundle = path.join(home, 'AgentBundles', 'ada.ouro');
  const dir = path.join(home, 'peer');
  const macCli = process.platform === 'darwin' && installed;
  const config = path.join(dir, 'config.json');
  const lane = { provider: 'github-copilot', model: 'synthetic-peer' };
  fs.mkdirSync(path.join(bundle, 'psyche'), { recursive: true });
  fs.mkdirSync(dir);
  fs.writeFileSync(config, JSON.stringify({ macs: { fixture: {} } }));
  fs.writeFileSync(path.join(bundle, 'agent.json'), JSON.stringify({ name: 'ada', outward: lane, inner: lane, senses: {}, desk: false, autoUpdate: false }));
  fs.writeFileSync(path.join(bundle, 'psyche', 'SOUL.md'), 'You are a synthetic peer in a disposable test.');

  const requests = [];
  const modelPaths = [];
  const holds = [1, 3].map(() => { let release; return { held: new Promise((resolve) => { release = resolve; }), release }; });
  const release = () => holds.forEach((h) => h.release());
  const model = http.createServer(async (req, res) => {
    modelPaths.push(`${req.method} ${req.url}`);
    if (req.method === 'GET' && req.url.endsWith('/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        object: 'list',
        data: [{ id: lane.model, object: 'model', supported_endpoints: ['/chat/completions'], capabilities: {
          family: 'synthetic', type: 'chat', supports: { streaming: true, tool_calls: true },
          limits: { max_context_window_tokens: 128000, max_output_tokens: 4096 },
        } }],
      }));
      return;
    }
    if (req.method !== 'POST' || !req.url.endsWith('/chat/completions')) { res.writeHead(404).end(); return; }
    const body = JSON.parse((await req.toArray()).join(''));
    requests.push(body);
    const text = ['The synthetic fixture is ready.', 'NO_REPLY', 'The answer outlived its client.'][requests.length - 1];
    if (requests.length === 1) await holds[0].held;
    if (requests.length === 3) await holds[1].held;
    const base = { id: 'synthetic-completion', object: 'chat.completion.chunk', model: lane.model };
    const chunks = [
      { ...base, choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] },
      { ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      { ...base, choices: [], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } },
    ];
    res.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(chunks.map((o) => `data: ${JSON.stringify(o)}\n\n`).join('') + 'data: [DONE]\n\n');
  });
  await new Promise((resolve) => model.listen(0, '127.0.0.1', resolve));
  t.after(async () => { release(); model.closeAllConnections(); await new Promise((resolve) => model.close(resolve)); });
  const credentials = path.join(home, 'fixture-credential.json');
  fs.writeFileSync(credentials, JSON.stringify({ token: 'synthetic-not-a-credential', base_url: `http://127.0.0.1:${model.address().port}` }), { mode: 0o600 });
  const env = {
    HOME: home, USERPROFILE: home, TMPDIR: home, TMP: home, TEMP: home, PATH: process.env.PATH,
    ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {}),
  };
  const ready = path.join(bundle, 'state', 'daemon.json');
  const children = new Set();
  const launch = (file, args, opts) => {
    const child = spawn(file, args, { ...opts, cwd: home, env: { ...env, ...opts.env } });
    const done = once(child, 'close');
    children.add(child);
    void done.then(() => children.delete(child), () => children.delete(child));
    return { child, done };
  };
  t.after(async () => {
    await Promise.all([...children].map(async (child) => {
      const done = once(child, 'close');
      child.kill();
      await done;
    }));
    assert.equal(children.size, 0);
  });
  const daemon = launch(nativeOuro, ['up', '--foreground', '--bundle', bundle, '--addr', '127.0.0.1:0', '--credential-file', credentials], { stdio: ['ignore', 'ignore', 'pipe'] });
  let daemonError = '';
  let turnError = '';
  daemon.child.stderr.setEncoding('utf8').on('data', (text) => { daemonError += text; });
  const until = async (label, check) => {
    const end = Date.now() + 15000;
    while (Date.now() < end) {
      if (await check()) return;
      assert.equal(daemon.child.exitCode, null, `the disposable daemon exited: ${daemonError}`);
      await pause(100);
    }
    const replyDir = path.join(dir, 'peer-replies');
    const results = fs.existsSync(replyDir) ? fs.readdirSync(replyDir).map((file) => fs.readFileSync(path.join(replyDir, file), 'utf8')) : [];
    assert.fail(`${label} (${modelPaths.join(', ')}): ${turnError || daemonError || results.join('\n') || 'no result'}`);
  };
  await until('daemon ready', () => fs.existsSync(ready));
  const gists = { in: {}, out: {} };
  const gh = await fakeGists(gists);
  t.after(() => gh.close());
  if (macCli) {
    const socket = net.createServer((connection) => connection.destroy());
    socket.listen('/tmp/ouroboros-daemon.sock');
    await once(socket, 'listening');
    t.after(() => new Promise((resolve) => socket.close(resolve)));
    const localBin = path.join(home, '.local', 'bin');
    fs.mkdirSync(localBin, { recursive: true });
    fs.symlinkSync(nativeOuro, path.join(localBin, 'ouro-v2'));
  }
  const insert = (id, text) => {
    const at = Date.now();
    gists.in[`${stamp(at)}-${id}.json`] = JSON.stringify({ id, at: new Date(at).toISOString(), text });
  };
  const attempts = [];
  const pending = () => Object.values(JSON.parse(fs.readFileSync(path.join(dir, 'peer-watch.json'), 'utf8')).replies);
  const journal = () => {
    const db = new DatabaseSync(path.join(bundle, 'state', 'ouro.db'), { readOnly: true });
    try { return db.prepare("SELECT idempotency_key, payload FROM inbound_journal WHERE idempotency_key LIKE 'housesitter-peer:%'").all(); }
    finally { db.close(); }
  };
  const received = (key) => process.platform === 'win32' ? journal().some((row) => row.idempotency_key === key) : hasIt('ada', key, { home });
  const watch = () => installedWatch({
    p: installedPeer({ dir, from: 'fixture@mac', token: 'synthetic-gist-token', env: { HOUSESITTER_GITHUB_API: gh.url, HOUSESITTER_PEER_IN: 'in', HOUSESITTER_PEER_OUT: 'out' } }),
    dir, home, agent: 'ada', bin: 'housesitter', probe: async () => true,
    has: received,
    turn: (opts) => installedTurn({ ...opts, bin: nativeOuro, waitMs: 5000, spawn: (file, args, options) => {
      assert.equal(args.includes('--trust'), false);
      attempts.push(args);
      const { child } = launch(file, args, { ...options, stdio: [options.stdio[0], options.stdio[1], 'pipe'] });
      child.stderr.setEncoding('utf8').on('data', (text) => { turnError += text; });
      return child;
    } }),
  });
  const tick = async () => {
    if (!macCli) return watch().tick();
    const { child, done } = launch(process.execPath, [path.join(installed, 'bin', 'housesitter.mjs'),
      'peer', 'watch', 'fixture', '--once', '--agent', 'ada', '--why', 'synthetic peer verification'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { HOUSESITTER_CONFIG: config, HOUSESITTER_GITHUB_API: gh.url, HOUSESITTER_PEER_IN: 'in', HOUSESITTER_PEER_OUT: 'out', GH_TOKEN: 'synthetic-gist-token' },
    });
    let diagnostic = '';
    for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', (text) => { diagnostic += text; });
    assert.equal((await done)[0], 0, diagnostic);
  };
  const writes = () => gh.requests.filter((r) => r.method === 'PATCH');
  gh.fail.push({ status: 503, message: 'synthetic response lost', afterWrite: true },
    { status: 429, message: 'synthetic backoff', headers: { 'Retry-After': '1' } });

  insert('000000a1', 'Is the synthetic fixture ready?');
  await tick();
  await until('the original turn reaches the model', () => requests.length === 1);
  const [{ idempotency_key: key, payload }] = journal();
  assert.equal(received(key), true);
  assert.deepEqual(journal().map((row) => row.idempotency_key), [key]);
  const original = JSON.parse(payload);
  assert.equal(original.trust, 'own');
  assert.deepEqual(gists.out, {}, 'the held turn has not answered yet');
  await tick();
  assert.deepEqual(journal().map((row) => row.idempotency_key), [key]);
  holds[0].release();
  await until('the original answer reaches the peer and its queued retry succeeds', async () => {
    await tick();
    return writes().length === 3;
  });
  assert.deepEqual(writes().map((request) => request.body), Array(3).fill(writes()[0].body));
  assert.deepEqual(Object.values(gists.out).map((value) => {
    const { re, text, to, op } = JSON.parse(value);
    return { re, text, to, op };
  }), [{ re: '000000a1', text: 'The synthetic fixture is ready.', to: 'housesitter', op: undefined }]);
  assert.equal(requests.length, 1, 'one original model turn; there is no later turn to relay its reply');

  const replay = launch(nativeOuro, ['run-turn', '--bundle', bundle, '--session', original.session,
    '--message', original.text, '--inbound-key', key, '--why', 'synthetic peer retry', '--json'], { stdio: 'ignore' });
  assert.equal((await replay.done)[0], 0);
  await tick();
  assert.equal(requests.length, 1, 'the same inbound key does not start another model turn');
  assert.deepEqual(journal().map((row) => row.idempotency_key), [key]);
  assert.equal(Object.keys(gists.out).length, 1);

  insert('000000a2', 'Thanks; no reply needed.');
  await tick();
  await until('intentional silence settles', async () => { await tick(); return pending().length === 0; });
  assert.equal(journal().length, 2);
  assert.equal(requests.length, 2);
  assert.equal(writes().length, 3, 'no more writes after the one logical answer and its transport retries');
  assert.match(fs.readFileSync(path.join(dir, 'peer-watch.log'), 'utf8'), /no peer reply needed for 000000a2/);

  if (macCli) {
    insert('000000a3', 'Does an answer survive losing its client?');
    await tick();
    await until('the third turn reaches the model', () => requests.length === 3);
    const { session } = JSON.parse(journal()[2].payload);
    assert.equal(spawnSync('/usr/bin/pkill', ['-KILL', '-f', `run-turn .*--session ${session}`]).status, 0, 'the turn\'s client was running');
    holds[1].release();
    await until('the saved answer reaches the peer', async () => { await tick(); return writes().length === 4; });
    await tick();
    assert.deepEqual(Object.values(gists.out).map((value) => JSON.parse(value)).filter((m) => m.re === '000000a3').map((m) => m.text), ['The answer outlived its client.']);
    assert.equal(requests.length, 3, 'reading the saved answer starts no turn');
    assert.equal(writes().length, 4);
  }
  console.log(`Native peer proof: ${macCli ? 'installed watcher' : 'watcher modules'}; one original own-trust answer, identical outbox retry, no new turn after replay, intentional silence${macCli ? ', an answer kept after its client was killed' : ''}.`);
});

test('peer send: the first goes at once, one immutable file in the Ouroboros-to-Housesitter gist; files over a day old go in the same PATCH', async () => {
  const { gists, gh, p, time, patches, queue, log } = await setup();
  const now = time.now;
  const old = `${stamp(now - 25 * 3600e3)}-0000000a.json`;
  const recent = `${stamp(now - 23 * 3600e3)}-0000000b.json`;
  gists[O_TO_H] = { [old]: '{}', [recent]: '{}', 'README.md': '# peer' };
  const r = await p.send('is the KVM awake?', { re: 'abc' });
  assert.equal(r.ok, true);
  assert.equal(r.status, 'sent');
  assert.deepEqual(r.pruned, [old]);
  assert.match(r.file, /^20261109T120000Z-[0-9a-f]{8}\.json$/);
  assert.equal(fileTime(r.file), now);
  const msg = JSON.parse(gists[O_TO_H][r.file]);
  assert.deepEqual(msg, { v: 1, id: r.id, at: '2026-11-09T12:00:00Z', from: 'ouroboros@mini', to: 'housesitter', text: 'is the KVM awake?', re: 'abc' });
  assert.deepEqual(Object.keys(gists[O_TO_H]).sort(), ['README.md', r.file, recent].sort());
  assert.equal(patches().length, 1);
  assert.equal(patches()[0].body.files[old], null);
  assert.ok(gh.requests.every((q) => q.auth === 'Bearer test-token' && q.ua));
  assert.deepEqual(log().map((e) => [e.dir, e.msg?.id]), [['sent', r.id], ['flush', undefined]]);
  assert.deepEqual(queue(), []);
  await assert.rejects(p.send(''), /needs some text/);
  await gh.close();
});

test('peer: a burst of 30 sends goes out at once, each when it is sent: no cap and no batching of our own', async () => {
  const { gists, gh, p, time, patches, queue } = await setup();
  const t0 = time.now;
  const sent = [];
  for (let i = 0; i < 30; i++) { time.now = t0 + i * 100; sent.push(await p.send(`news ${i}`)); }
  assert.deepEqual([...new Set(sent.map((r) => r.status))], ['sent']);
  assert.equal(patches().length, 30);
  for (const r of sent) assert.equal(JSON.parse(gists[O_TO_H][r.file]).id, r.id);
  assert.deepEqual(queue(), []);
  assert.deepEqual(await p.flush(), { ok: true, sent: [], queued: 0 });
  await gh.close();
});

test('peer: GitHub\'s rate limit (403 with Retry-After) keeps messages queued, logs the wait, and they go then', async () => {
  const { gh, p, time, patches, queue, log } = await setup();
  const t0 = time.now;
  gh.fail.push({ status: 403, headers: { 'Retry-After': '120' }, message: 'You have exceeded a secondary rate limit' });
  const r = await p.send('signed in');
  assert.deepEqual([r.status, r.rate_limited, r.retry_at, r.queued], ['queued', true, '2026-11-09T12:02:00Z', 1]);
  time.now = t0 + 30e3;
  const q = await p.send('and enrolled');
  assert.deepEqual([q.status, q.retry_at], ['queued', '2026-11-09T12:02:00Z']);
  assert.equal(patches().length, 1, 'nothing written while GitHub asked us to wait');
  assert.deepEqual(log().filter((e) => e.event === 'peer-wait').map((e) => [e.retry_at, e.queued, e.status]), [['2026-11-09T12:02:00Z', 1, 403]]);
  time.now = t0 + 121e3;
  const done = await p.flush();
  assert.deepEqual(done.sent, [r.id, q.id]);
  assert.equal(patches().length, 2);
  assert.deepEqual(queue(), []);
  // A 429 with only x-ratelimit-reset waits until that reset; a 403 that isn't a rate limit is an error, still queued.
  gh.fail.push({ status: 429, headers: { 'X-RateLimit-Reset': String(Math.floor((t0 + 600e3) / 1000)), 'X-RateLimit-Remaining': '0' }, message: 'API rate limit exceeded' });
  assert.equal((await p.send('three')).retry_at, '2026-11-09T12:10:00Z');
  time.now = t0 + 601e3;
  // GitHub sends x-ratelimit-reset on every answer: with some remaining, a 403 is a real refusal, not a wait.
  gh.fail.push({ status: 403, headers: { 'X-RateLimit-Reset': String(Math.floor((t0 + 3000e3) / 1000)), 'X-RateLimit-Remaining': '4000' }, message: 'Resource not accessible by personal access token' });
  const denied = await p.send('four');
  assert.equal(denied.status, 'queued');
  assert.match(denied.error, /HTTP 403/);
  assert.equal(denied.rate_limited, undefined);
  assert.deepEqual((await p.flush()).sent.length, 2);
  await gh.close();
});

test('peer: a failed write keeps the message queued; a fresh process (a restart) sends it', async () => {
  const { gists, gh, dir, env, time, make, queue } = await setup();
  const broken = peer({ dir, env: { ...env, HOUSESITTER_PEER_OUT: 'missing' }, from: 'ouroboros@mini', clock: () => time.now });
  const r = await broken.send('hello?');
  assert.equal(r.status, 'queued');
  assert.match(r.error, /HTTP 404/);
  assert.equal(queue().length, 1);
  time.now += 30e3;
  const again = make();
  assert.deepEqual((await again.flush()).sent, [r.id]);
  assert.equal(JSON.parse(gists[O_TO_H][r.file]).text, 'hello?');
  await gh.close();
});

test('peer inbox flushes what is still queued; a peek does not', async () => {
  const { gists, gh, p, time, patches } = await setup();
  gh.fail.push({ status: 429, headers: { 'Retry-After': '60' }, message: 'rate limit' });
  const q = await p.send('two');
  time.now += 61e3;
  await p.inbox({ mark: false });
  assert.equal(patches().length, 1);
  const got = await p.inbox();
  assert.deepEqual(got.outbox.sent, [q.id]);
  assert.ok(gists[O_TO_H][q.file]);
  assert.equal(patches().length, 2);
  await gh.close();
});

test('peer inbox: Housesitter\'s messages oldest first, each once; 304 is nothing new; truncated files come whole', async () => {
  const { gists, gh, dir, p } = await setup();
  gists[H_TO_O]['20261109T100500Z-00000002.json'] = JSON.stringify({ v: 1, id: 'm2', at: '2026-11-09T10:05:00Z', from: 'housesitter@comet', text: 'second' });
  gists[H_TO_O]['20261109T100000Z-00000001.json'] = JSON.stringify({ v: 1, id: 'm1', at: '2026-11-09T10:00:00Z', from: 'housesitter@comet', text: 'first' });
  gists[H_TO_O]['20261109T100100Z-00000003.json'] = 'not json';
  const r = await p.inbox();
  assert.deepEqual(r.messages.map((m) => m.text), ['first', 'second']);
  assert.deepEqual(await p.inbox(), { ok: true, messages: [], unchanged: true });
  assert.ok(gh.requests.at(-1).etag);
  const big = 'y'.repeat(4000);
  gists[H_TO_O]['20261109T101000Z-00000004.json'] = JSON.stringify({ v: 1, id: 'm4', at: '2026-11-09T10:10:00Z', text: big });
  gh.truncate.add('20261109T101000Z-00000004.json');
  const peek = await p.inbox({ mark: false });
  assert.deepEqual(peek.messages.map((m) => m.id), ['m4']);
  const r3 = await p.inbox();
  assert.equal(r3.messages[0].text, big);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'peer-seen.json'), 'utf8')), ['m1', 'm2', 'm4']);
  await gh.close();
});

const cli = (args, env) => new Promise((resolve) => {
  execFile(process.execPath, [BIN, ...args], { encoding: 'utf8', env: { ...process.env, ...env } }, (err, stdout, stderr) => resolve({ status: err ? err.code : 0, stdout, stderr }));
});

test('housesitter peer send, flush and inbox from the shell; the queue outlives each process', async () => {
  const { gists, gh, dir, env } = await setup();
  const e = { ...env, HOUSESITTER_CONFIG: path.join(dir, 'config.json'), COPILOT_SESSION_ID: '', COPILOT_AGENT_SESSION_ID: '', COPILOT_CLI: '' };
  const s = await cli(['peer', 'send', 'which', 'sessions', 'resumed?', '--re', 'h1', '--json', '--why', 'the person asked'], e);
  assert.equal(s.status, 0, s.stderr);
  const sent = JSON.parse(s.stdout);
  assert.equal(sent.status, 'sent');
  const msg = JSON.parse(gists[O_TO_H][sent.file]);
  assert.equal(msg.text, 'which sessions resumed?');
  assert.equal(msg.re, 'h1');
  assert.match(msg.from, /^ouroboros@/);
  gh.fail.push({ status: 403, headers: { 'Retry-After': '3600' }, message: 'You have exceeded a secondary rate limit' });
  const q = await cli(['peer', 'send', 'and', 'the', 'browser?', '--why', 'the person asked'], e);
  assert.match(q.stdout, /^queued [0-9a-f]{8} for housesitter: GitHub asked us to wait; it goes out after \d{4}-/);
  assert.equal(Object.keys(gists[O_TO_H]).length, 1);
  assert.match((await cli(['peer', 'flush', 'studio', '--why', 'the person asked'], e)).stdout, /^1 queued: GitHub asked us to wait; they go out after /);
  fs.writeFileSync(path.join(dir, 'peer-flush.json'), '{}'); // the wait is over
  const q2 = JSON.parse((await cli(['peer', 'send', 'later', '--json', '--why', 'the person asked'], e)).stdout);
  assert.equal(q2.status, 'sent');
  gists[H_TO_O]['20261109T100000Z-0000000c.json'] = JSON.stringify({ v: 1, id: 'c1', at: '2026-11-09T10:00:00Z', from: 'housesitter@comet', text: 'unlocked; desktop is back' });
  const i = await cli(['peer', 'inbox'], e);
  assert.equal(i.status, 0, i.stderr);
  assert.match(i.stdout, /housesitter@comet {2}c1\nunlocked; desktop is back/);
  assert.equal(Object.keys(gists[O_TO_H]).length, 3);
  assert.ok(gists[O_TO_H][q2.file]);
  const u = await cli(['peer', 'send', 'about', 'to', 'restart', '--now', '--why', 'the person asked'], e);
  assert.match(u.stdout, /^sent [0-9a-f]{8} to housesitter/);
  assert.equal((await cli(['peer', 'flush', 'studio', '--now', '--why', 'the person asked'], e)).stdout.trim(), 'nothing queued');
  assert.equal((await cli(['peer', 'inbox'], e)).stdout.trim(), 'nothing new');
  assert.ok(fs.existsSync(path.join(dir, 'peer-seen.json')));
  assert.equal((await cli(['peer', 'send'], e)).status, 2);
  assert.equal((await cli(['peer', 'shout'], e)).status, 2);
  const help = (await cli(['help', 'peer', 'send'], e)).stdout;
  assert.match(help, /housesitter peer send <text>/);
  assert.match(help, /housesitter peer send <text> --why "the person asked"/);
  assert.match((await cli(['help', 'peer', 'flush'], e)).stdout, /housesitter peer flush/);
  await gh.close();
});

const hmsg = (id, at, text) => [`${stamp(Date.parse(at))}-${id.padStart(8, '0')}.json`, JSON.stringify({ v: 1, id, at, from: 'housesitter@comet', text })];
const fakeExec = (codes = []) => { const calls = []; return { calls, exec: async (file, argv) => { calls.push([file, ...argv]); const code = codes.shift() ?? 0; return { code, stdout: '', stderr: code ? 'daemon down' : '' }; } }; };
const watchLog = (dir) => fs.readFileSync(path.join(dir, 'peer-watch.log'), 'utf8').trim().split('\n');
const watchState = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'peer-watch.json'), 'utf8'));

test('peer watch wakes the agent once per new message, marks nothing read and never writes', async () => {
  const { gists, gh, dir, time, p, patches } = await setup();
  const x = fakeExec();
  const w = peerWatch({ p, dir, restartDir: path.join(scratchRoot, 'no-restart'), agent: 'ouroboros', ouro: '/bin/ouro', bin: '/h/bin/housesitter.mjs', node: '/n/node', exec: x.exec, clock: () => time.now, probe: async () => true });
  await w.tick();
  assert.equal(x.calls.length, 0);
  const [f1, c1] = hmsg('a1', '2026-11-09T11:59:00Z', 'the Mac is at the login window');
  gists[H_TO_O][f1] = c1;
  await w.tick();
  assert.equal(x.calls.length, 1);
  assert.deepEqual(x.calls[0].slice(0, 4), ['/bin/ouro', 'msg', '--to', 'ouroboros']);
  assert.match(x.calls[0][6], /^1 new message from Housesitter on the peer link:\n\n\[2026-11-09T11:59:00Z, id a1\] the Mac is at the login window\n\nTo answer: '\/n\/node' '\/h\/bin\/housesitter\.mjs' peer send <text> --why/);
  assert.equal(x.calls[0][4], '--why');
  assert.match(x.calls[0][5], /relays what Housesitter/, 'the reason says why the wake comes');
  await w.tick();
  assert.equal(gh.requests.at(-1).etag !== undefined, true);
  assert.equal(x.calls.length, 1);
  const [f2, c2] = hmsg('a2', '2026-11-09T12:00:30Z', `tell-ari: ${'z'.repeat(400)}`);
  gists[H_TO_O][f2] = c2;
  await w.tick();
  assert.equal(x.calls.length, 2);
  assert.ok(x.calls[1][6].includes(`id a2] tell-ari: ${'z'.repeat(400)}\n`), 'the whole message');
  assert.equal(fs.existsSync(path.join(dir, 'peer-seen.json')), false);
  assert.deepEqual((await p.inbox()).messages.map((m) => m.id), ['a1', 'a2']);
  await w.tick();
  assert.equal(x.calls.length, 2);
  assert.equal(patches().length, 0);
  assert.match(watchLog(dir).join('\n'), /woke ouroboros for a1\n.*tick: unchanged\n.*woke ouroboros for a2/);
  await gh.close();
});

test('peer watch: a failed ouro msg backs off and retries; a rate-limited read waits for the reset', async () => {
  const { gists, gh, dir, env, time } = await setup();
  let limited = 0;
  const fetchFn = async (url, o) => (limited-- > 0
    ? new Response('{"message":"API rate limit exceeded"}', { status: 403, headers: { 'x-ratelimit-reset': String(time.now / 1000 + 600) } })
    : fetch(url, o));
  const p = peer({ dir, env, fetchFn, clock: () => time.now });
  const x = fakeExec([1]);
  const w = peerWatch({ p, dir, restartDir: path.join(scratchRoot, 'no-restart'), ouro: '/bin/ouro', bin: 'hs', every: 30, exec: x.exec, clock: () => time.now, probe: async () => true });
  const [f1, c1] = hmsg('b1', '2026-11-09T11:59:00Z', 'hello');
  gists[H_TO_O][f1] = c1;
  await w.tick();
  assert.equal(x.calls.length, 1);
  assert.match(watchLog(dir).at(-1), /wake failed: exit 1: daemon down; retry in 60 s/);
  time.now += 30e3;
  await w.tick();
  assert.equal(x.calls.length, 1);
  time.now += 31e3;
  await w.tick();
  assert.equal(x.calls.length, 2);
  assert.match(watchLog(dir).at(-1), /woke ouroboros for b1/);
  const [f2, c2] = hmsg('b2', '2026-11-09T12:02:00Z', 'again');
  gists[H_TO_O][f2] = c2;
  limited = 1;
  await w.tick();
  assert.match(watchLog(dir).at(-1), /read rate-limited \(HTTP 403\); next read after 2026-11-09T12:11:01Z/);
  const gets = gh.requests.length;
  time.now += 300e3;
  await w.tick();
  assert.equal(gh.requests.length, gets);
  time.now += 301e3;
  await w.tick();
  assert.equal(x.calls.length, 3);
  assert.match(x.calls[2][6], /id b2\] again/);
  const nowhere = peerWatch({ p, restartDir: path.join(scratchRoot, 'no-restart'), dir: fs.mkdtempSync(path.join(scratchRoot, 'peer-')), ouro: null, bin: 'hs', exec: x.exec, clock: () => time.now, probe: async () => true });
  await nowhere.tick();
  assert.equal(x.calls.length, 3);
  await gh.close();
});

test('peer watch retries an unconfirmed batch with its original key, apart from later arrivals', async (t) => {
  const { gists, gh, dir, time, p } = await setup();
  t.after(gh.close);
  const keys = [], journal = new Set();
  let later = false;
  const watch = () => peerWatch({
    p, dir, ouro: '/bin/ouro', bin: 'hs', clock: () => time.now, probe: async () => true,
    exec: async () => ({ code: 1, stderr: 'ada runs on ouro-v2' }), has: (key) => journal.has(key),
    turn: async ({ inboundKey, text }) => {
      keys.push(inboundKey);
      if (text.includes('id b3')) {
        assert.doesNotMatch(text, /id b[12]/);
        later = true;
      } else if (keys.length > 1) {
        await new Promise(setImmediate);
        assert.ok(later, 'new arrivals do not wait for a missing receipt');
      }
      if (keys.length === 1) return { code: 0 }; // exit alone is not a receipt
      journal.add(inboundKey);
      return { code: 1, stderr: 'reply lost' };
    },
  });
  const original = [hmsg('b1', '2026-11-09T11:58:00Z', 'one'), hmsg('b2', '2026-11-09T11:59:00Z', 'two')];
  gists[H_TO_O] = Object.fromEntries(original);
  await watch().tick();
  assert.match(watchLog(dir).at(-1), /unconfirmed.*retry in 60 s/);
  assert.equal(watchState(dir).etag, undefined);
  assert.deepEqual(watchState(dir).woken ?? [], []);
  time.now += 30000;
  await watch().tick();
  assert.equal(keys.length, 1);
  gists[H_TO_O] = Object.fromEntries([...original, hmsg('b3', '2026-11-09T12:00:30Z', 'three')]);
  time.now += 30000;
  await watch().tick();
  assert.ok(keys[0]);
  assert.equal(keys.length, 3);
  assert.equal(keys[1], keys[0]);
  assert.notEqual(keys[2], keys[0]);
  assert.deepEqual(watchState(dir).woken.sort(), ['b1', 'b2', 'b3']);
  await watch().tick();
  assert.ok(gh.requests.at(-1).etag);
  assert.equal(journal.size, 2);
  assert.deepEqual((await p.inbox()).messages.map((m) => m.id), ['b1', 'b2', 'b3']);
});

test('peer watch recovers a receipt after a crash between dispatch and saving the result', async (t) => {
  const { gists, gh, dir, time, p } = await setup();
  t.after(gh.close);
  let taken;
  const watch = () => peerWatch({
    p, dir, ouro: '/bin/ouro', bin: 'hs', clock: () => time.now, probe: async () => true,
    exec: async () => ({ code: 1, stderr: 'ada runs on ouro-v2' }), has: (key) => key === taken,
    turn: async ({ inboundKey, text }) => {
      if (!taken) {
        assert.deepEqual(watchState(dir).waking[0].ids, ['c1'], 'saved before dispatch');
        taken = inboundKey;
        throw new Error('watch interrupted');
      }
      assert.doesNotMatch(text, /id c1/);
      assert.match(text, /id c2/);
      taken = inboundKey;
      return { code: 0 };
    },
  });
  const first = hmsg('c1', '2026-11-09T11:59:00Z', 'one');
  gists[H_TO_O] = Object.fromEntries([first]);
  await assert.rejects(watch().tick(), /watch interrupted/);
  gists[H_TO_O] = Object.fromEntries([first, hmsg('c2', '2026-11-09T12:00:00Z', 'two')]);
  await watch().tick();
  assert.deepEqual(watchState(dir).woken, ['c1', 'c2']);
});

test('peer watch does not retry a partial download or acknowledge a message read separately', async (t) => {
  const { gists, gh, dir, env, time } = await setup();
  t.after(gh.close);
  const second = hmsg('c4', '2026-11-09T11:59:00Z', 'two');
  gists[H_TO_O] = Object.fromEntries([hmsg('c3', '2026-11-09T11:58:00Z', 'one'), second]);
  gh.truncate.add(second[0]);
  let offline = false;
  const p = peer({ dir, env, fetchFn: (url, opts) => {
    if (offline === 'listing') return Response.json({ truncated: true, files: {} });
    if (offline && url.includes('/raw/')) return new Response('unavailable', { status: 503 });
    return fetch(url, opts);
  } });
  const attempts = [], journal = new Set();
  const w = peerWatch({
    p, dir, ouro: '/bin/ouro', bin: 'hs', clock: () => time.now, probe: async () => true,
    exec: async () => ({ code: 1, stderr: 'ada runs on ouro-v2' }), has: (key) => journal.has(key),
    turn: async ({ inboundKey, text }) => {
      attempts.push({ inboundKey, text });
      if (attempts.length > 1) journal.add(inboundKey);
      return { code: 0 };
    },
  });
  await w.tick();
  time.now += 60000;
  offline = true;
  await w.tick();
  assert.match(watchLog(dir).at(-1), /read failed: .*503/);
  offline = 'listing';
  await w.tick();
  assert.match(watchLog(dir).at(-1), /read failed: .*incomplete peer gist/);
  assert.equal(attempts.length, 1);
  offline = false;
  fs.writeFileSync(path.join(dir, 'peer-seen.json'), JSON.stringify(['c4']));
  await w.tick();
  assert.equal(attempts[1].inboundKey, attempts[0].inboundKey);
  assert.doesNotMatch(attempts[1].text, /id c4/);
  assert.deepEqual(watchState(dir).woken, ['c3']);
});

test('peer watch survives a state file cut short, and says when a message went before its wake arrived', async (t) => {
  const { gists, gh, dir, time, p } = await setup();
  t.after(gh.close);
  gists[H_TO_O] = Object.fromEntries([hmsg('e1', '2026-11-09T11:59:00Z', 'one')]);
  fs.writeFileSync(path.join(dir, 'peer-watch.json'), '{"woken":["e');
  const ok = fakeExec([1]);
  const w = peerWatch({ p, dir, ouro: '/bin/ouro', bin: 'hs', clock: () => time.now, probe: async () => true, exec: ok.exec });
  await w.tick();
  assert.equal(ok.calls.length, 1);
  assert.match(watchLog(dir)[0], /could not read peer-watch\.json: kept as peer-watch\.json\.unreadable/);
  assert.equal(fs.readFileSync(path.join(dir, 'peer-watch.json.unreadable'), 'utf8'), '{"woken":["e');
  gists[H_TO_O] = {};
  await w.tick();
  assert.match(watchLog(dir).join('\n'), /no longer waking ouroboros for e1/);
  assert.deepEqual(watchState(dir).waking, []);
});

test('peer watch and --once cannot claim overlapping batches', async (t) => {
  const { gists, gh, dir, p } = await setup();
  t.after(gh.close);
  const first = hmsg('c5', '2026-11-09T11:59:00Z', 'one');
  gists[H_TO_O] = Object.fromEntries([first]);
  const stale = path.join(dir, `peer-watch.${process.pid}.${crypto.randomUUID()}.lock`);
  fs.writeFileSync(stale, '');
  fs.utimesSync(stale, 1, 1); // a previous process with our PID
  const calls = [];
  const watch = () => peerWatch({
    p, dir, ouro: '/bin/ouro', bin: 'hs', probe: async () => true,
    exec: async (_, argv) => {
      calls.push(argv.at(-1));
      if (calls.length === 1) {
        gists[H_TO_O] = Object.fromEntries([first, hmsg('c6', '2026-11-09T12:00:00Z', 'two')]);
        await watch().tick();
      }
      return { code: 0 };
    },
  });
  await watch().tick();
  await watch().tick();
  assert.equal(calls.length, 2);
  assert.doesNotMatch(calls[1], /id c5/);
  assert.match(calls[1], /id c6/);
  assert.deepEqual(watchState(dir).woken, ['c5', 'c6']);
});

test('peer watch leaves an interrupted unkeyed send unconfirmed, without replaying it or hiding later messages', async (t) => {
  const { gists, gh, dir, time, p } = await setup();
  t.after(gh.close);
  const calls = [];
  const watch = () => peerWatch({
    p, dir, ouro: '/bin/ouro', bin: 'hs', clock: () => time.now, probe: async () => true,
    exec: async (_, argv) => {
      calls.push(argv.at(-1));
      return calls.length === 1 ? { code: 1, uncertain: true, stderr: 'timeout' } : { code: 0 };
    },
  });
  const first = hmsg('d1', '2026-11-09T11:59:00Z', 'one');
  gists[H_TO_O] = Object.fromEntries([first]);
  await watch().tick();
  assert.match(watchLog(dir).at(-1), /unconfirmed for d1.*peer inbox --peek/);
  assert.deepEqual(watchState(dir).woken ?? [], []);
  time.now += 180000;
  gists[H_TO_O] = Object.fromEntries([first, hmsg('d2', '2026-11-09T12:03:00Z', 'two')]);
  await watch().tick();
  assert.equal(calls.length, 2);
  assert.doesNotMatch(calls[1], /id d1/);
  assert.deepEqual(watchState(dir).woken, ['d2']);
  assert.deepEqual((await p.inbox()).messages.map((m) => m.id), ['d1', 'd2']);
});

test('peer watch wakes an agent on ouro-v2 with a turn: one for the whole backlog, saying how long the wakes had failed', async (t) => {
  const { gists, gh, dir, time, p } = await setup();
  t.after(gh.close);
  const v2 = { code: 1, stdout: '', stderr: "ouroboros runs on ouro-v2, which doesn't read ouro msg's queue" };
  const turns = [];
  let ok = false;
  const journal = new Set();
  const w = peerWatch({
    p, dir, restartDir: path.join(scratchRoot, 'no-restart'), ouro: '/bin/ouro', bin: 'hs', every: 30, exec: async () => v2,
    has: (key) => journal.has(key), clock: () => time.now, probe: async () => true,
    turn: async (x) => {
      turns.push(x);
      if (ok) journal.add(x.inboundKey);
      return { code: ok ? 0 : 1, stderr: ok ? '' : 'no credential' };
    },
  });
  for (const id of ['c1', 'c2', 'c3']) { const [f, c] = hmsg(id, `2026-11-09T11:5${id[1]}:00Z`, `note ${id}`); gists[H_TO_O][f] = c; }
  const dead = new Date(time.now).toISOString().slice(0, 19);
  await w.tick();
  assert.match(watchLog(dir).at(-1), /wake unconfirmed: exit 1: no credential/);
  ok = true; time.now += 2 * 3600e3;
  await w.tick();
  assert.equal(turns.length, 2, 'one turn for all three');
  assert.match(turns[1].text, new RegExp(`^3 new messages [^]*id c1\\] note c1\\n[^]*id c3\\] note c3\\n[^]*had been failing since ${dead}Z.*in your own time`));
  assert.equal(turns[1].notice, null, 'a wake may be acted on');
  assert.match(turns[1].session, /^peer-[0-9a-f]{64}$/);
  time.now += 60e3;
  const [f4, c4] = hmsg('c4', '2026-11-09T14:01:00Z', 'fresh'); gists[H_TO_O][f4] = c4;
  await w.tick();
  assert.match(turns[2].text, /^1 new message /);
  assert.doesNotMatch(turns[2].text, /failing since/);
  ok = false;
  const [f5, c5] = hmsg('c5', '2026-11-09T14:02:00Z', 'five'); gists[H_TO_O][f5] = c5;
  await w.tick();
  await p.inbox(); // the agent read it by itself
  ok = true; time.now += 72 * 3600e3;
  await w.tick();
  const [f6, c6] = hmsg('c6', '2026-11-12T14:02:00Z', 'six'); gists[H_TO_O][f6] = c6;
  time.now += 60e3;
  await w.tick();
  assert.match(turns.at(-1).text, /id c6\] six/);
  assert.doesNotMatch(turns.at(-1).text, /failing since/);
  for (let i = 10; i < 22; i++) { const [f, c] = hmsg(`d${i}`, `2026-11-12T15:${i}:00Z`, i === 21 ? 'y'.repeat(3000) : `n${i}`); gists[H_TO_O][f] = c; }
  time.now += 60e3;
  await w.tick();
  assert.match(turns.at(-1).text, /^12 new messages [^]*id d12\] n12\n[^]*y{2000}… \(cut; [^]*\n\n2 older not shown; they are still in peer inbox\. Write your reply to Housesitter as your final answer/);
  assert.doesNotMatch(turns.at(-1).text, /id d11\]/);
});

test('peer watch sends what GitHub\'s rate limit kept queued, once the wait is over', async () => {
  const { gh, dir, time, p, patches, queue } = await setup();
  gh.fail.push({ status: 429, headers: { 'Retry-After': '120' }, message: 'rate limit' });
  await p.send('first');
  const w = peerWatch({ p, dir, restartDir: path.join(scratchRoot, 'no-restart'), ouro: '/bin/ouro', bin: 'hs', exec: fakeExec().exec, clock: () => time.now, probe: async () => true });
  await w.tick();
  assert.equal(patches().length, 1);
  assert.equal(queue().length, 1);
  assert.match(watchLog(dir).at(-1), /GitHub asked us to wait: 1 queued until /);
  time.now += 121e3;
  await w.tick();
  assert.equal(patches().length, 2);
  assert.deepEqual(queue(), []);
  assert.match(watchLog(dir).at(-1), /flushed 1 queued message: /);
  await gh.close();
});

test('peer send signs as who sent it: --as, a Copilot session, else Ouroboros', async () => {
  const { gists, gh, dir, env } = await setup();
  const e = { ...env, HOUSESITTER_CONFIG: path.join(dir, 'config.json'), COPILOT_SESSION_ID: '', COPILOT_AGENT_SESSION_ID: '', COPILOT_CLI: '' };
  const as = JSON.parse((await cli(['peer', 'send', 'hi', '--as', 'Ari Mini!', '--json', '--now', '--why', 'the person asked'], e)).stdout);
  assert.match(JSON.parse(gists[O_TO_H][as.file]).from, /^ari-mini@/);
  const cp = JSON.parse((await cli(['peer', 'send', 'hi', '--json', '--now', '--why', 'the person asked'], { ...e, COPILOT_SESSION_ID: '0e4b7d7c-aaaa' })).stdout);
  assert.match(JSON.parse(gists[O_TO_H][cp.file]).from, /^copilot-0e4b7d7c@/);
  await gh.close();
});

test('housesitter peer send signs when a key exists, accepts signin, and refuses an unknown or empty --op', async () => {
  const { gists, gh, dir, env } = await setup();
  const { ensureKey, signMac, parseOps, formatOps, DEFAULT_STANDING_OPS } = await import('../src/peer-sign.mjs');
  const e = { ...env, HOUSESITTER_CONFIG: path.join(dir, 'config.json') };
  const nokey = await cli(['peer', 'send', 'x', '--op', 'signin', '--why', 'the person asked'], e);
  assert.notEqual(nokey.status, 0, '--op without a key is refused');
  const k = ensureKey(dir, 'mac-host');
  const r = JSON.parse((await cli(['peer', 'send', 'install this key', '--op', 'root-key', '--json', '--now', '--why', 'the person asked'], e)).stdout);
  const m = JSON.parse(gists[O_TO_H][r.file]);
  assert.equal(m.op, 'root-key');
  assert.deepEqual(m.sig, { kid: 'mac-host', mac: signMac(k.key, m) });
  const signinText = 'what: SSO in browser\nwhy: unattended job paused\nresume: shepherd signin done 11223344';
  const sr = JSON.parse((await cli(['peer', 'send', signinText, '--op', 'signin', '--json', '--now', '--why', 'the person asked'], e)).stdout);
  const sm = JSON.parse(gists[O_TO_H][sr.file]);
  assert.equal(sm.op, 'signin');
  assert.equal(sm.text, signinText);
  assert.deepEqual(sm.sig, { kid: 'mac-host', mac: signMac(k.key, sm) });
  const bad = await cli(['peer', 'send', 'x', '--op', 'format-disk', '--why', 'the person asked'], e);
  assert.equal(bad.status, 2);
  const emptyOp = await cli(['peer', 'send', 'x', '--op', '', '--why', 'the person asked'], e);
  assert.equal(emptyOp.status, 2);
  assert.deepEqual(parseOps(undefined), ['root-key', 'seal-secret', 'signin']);
  assert.deepEqual(DEFAULT_STANDING_OPS, ['root-key', 'seal-secret', 'signin']);
  assert.deepEqual(parseOps('signin'), ['signin']);
  assert.deepEqual(parseOps('root-key, signin, root-key'), ['root-key', 'signin']);
  assert.equal(formatOps(['signin']), 'signin');
  assert.equal(formatOps(['root-key', 'seal-secret']), 'root-key and seal-secret');
  assert.equal(formatOps(['root-key', 'seal-secret', 'signin']), 'root-key, seal-secret and signin');
  for (const invalid of ['', ',', 'signin,', 'format-disk', 'root-key,format-disk']) {
    assert.throws(() => parseOps(invalid), (err) => err.code === 'input-invalid', `rejects ${JSON.stringify(invalid)}`);
  }
  const badAuth = await cli(['peer', 'authorize', 'studio', '--ops', 'format-disk', '--why', 'the person asked'], e);
  assert.equal(badAuth.status, 2);
  assert.match(badAuth.stderr, /--ops/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8')).peer, undefined, 'invalid --ops leaves config untouched');
  await gh.close();
});

test('housesitter peer watch --once from the shell', async () => {
  const { gists, gh, dir, env } = await setup();
  const calls = path.join(dir, 'ouro-calls.txt');
  const ouro = path.join(dir, 'ouro');
  fs.writeFileSync(ouro, `#!/bin/sh\nprintf '%s|' "$@" >> '${calls}'\necho >> '${calls}'\n`, { mode: 0o755 });
  const [f1, c1] = hmsg('c9', '2026-11-09T11:59:00Z', 'up again');
  gists[H_TO_O][f1] = c1;
  const r = await cli(['peer', 'watch', 'studio', '--once', '--agent', 'ouroboros', '--ouro', ouro, '--why', 'the person asked'], { ...env, HOUSESITTER_CONFIG: path.join(dir, 'config.json') });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /woke ouroboros for c9/);
  assert.match(fs.readFileSync(calls, 'utf8'), /^msg\|--to\|ouroboros\|--why\|Housesitter's peer watch on this Mac relays what Housesitter.*\|1 new message from Housesitter [^]*id c9\] up again\n[^]*bin\/housesitter\.mjs' peer send <text> --why/);
  await gh.close();
});

test('peer: without GH_TOKEN it reads with gh\'s token for the gists\' owner, not gh\'s active account', async () => {
  const { gh, dir, env } = await setup();
  delete env.GH_TOKEN;
  const calls = [];
  const ghToken = (_run, o) => { calls.push(o.user); return `tok-${o.user}`; };
  const r = await peer({ dir, env, ghToken }).inbox({ mark: false });
  assert.equal(r.ok, true);
  assert.deepEqual(calls, [OWNER]);
  assert.equal(gh.requests.at(-1).auth, `Bearer tok-${OWNER}`);
  await peer({ dir, env, ghToken, user: 'someone' }).inbox({ mark: false });
  assert.equal(calls.at(-1), 'someone');
  await gh.close();
});

test('ghCliToken: asks gh for the named login, and falls back to gh\'s active account when gh has no such login', () => {
  const seen = [];
  const run = (cmd, args) => { seen.push(args.join(' ')); return args.includes('--user') ? (args.includes('arimendelow') ? { status: 0, stdout: 'owner\n' } : { status: 1, stdout: '' }) : { status: 0, stdout: 'active\n' }; };
  assert.equal(ghCliToken(run, { user: 'arimendelow' }), 'owner');
  assert.equal(ghCliToken(run, { user: 'nobody' }), 'active');
  assert.equal(ghCliToken(run), 'active');
  assert.deepEqual(seen, ['auth token --hostname github.com --user arimendelow', 'auth token --hostname github.com --user nobody', 'auth token', 'auth token']);
});

test('peer watch tells Housesitter after two ticks without the daemon, and once when it answers again', async () => {
  const { gists, gh, dir, time, p } = await setup();
  let alive = true;
  const w = peerWatch({ p, dir, restartDir: path.join(scratchRoot, 'no-restart'), ouro: '/bin/ouro', bin: 'hs', exec: fakeExec().exec, clock: () => time.now, probe: async () => alive, host: 'mini' });
  const sent = () => Object.values(gists[O_TO_H]).map((c) => JSON.parse(c).text);
  await w.tick();
  alive = false;
  await w.tick();
  assert.equal(sent().length, 0, 'one missed tick is not news');
  time.now += 30e3;
  await w.tick();
  time.now += 30e3;
  await w.tick();
  assert.equal(sent().length, 1);
  assert.match(sent()[0], /^peer-watch on mini: ouroboros's Ouro daemon on this Mac isn't answering on \/tmp\/ouroboros-daemon\.sock \(since .*\)\. If you want it back, peer_bring_back_ouroboros/);
  alive = true;
  time.now += 30e3;
  await w.tick();
  assert.equal(sent().length, 2);
  assert.match(sent()[1], /^peer-watch on mini: ouroboros's daemon answers again \(down since /);
  await gh.close();
});

test('peer watch runs `ouro up` once for a do: ouro-up message, reports back, then wakes the agent', async () => {
  const { gists, gh, dir, time, p } = await setup();
  let alive = false;
  const calls = [];
  const exec = async (file, argv, opts) => { calls.push([file, ...argv, opts?.timeoutMs]); if (argv[0] === 'up') alive = true; return { code: 0, stdout: '', stderr: '' }; };
  const w = peerWatch({ p, dir, restartDir: path.join(scratchRoot, 'no-restart'), ouro: '/bin/ouro', bin: 'hs', exec, clock: () => time.now, probe: async () => alive, host: 'mini' });
  const name = `${stamp(Date.parse('2026-11-09T11:59:00Z'))}-000000c1.json`;
  gists[H_TO_O][name] = JSON.stringify({ v: 1, id: 'c1', at: '2026-11-09T11:59:00Z', from: 'housesitter@comet', text: 'your daemon went quiet; bringing it back', do: 'ouro-up' });
  await w.tick();
  assert.deepEqual(calls[0], ['/bin/ouro', 'up', 300000]);
  assert.deepEqual(calls[1].slice(0, 4), ['/bin/ouro', 'msg', '--to', 'ouroboros']);
  const back = Object.values(gists[O_TO_H]).map((c) => JSON.parse(c));
  assert.equal(back.length, 1);
  assert.equal(back[0].re, 'c1');
  assert.match(back[0].text, /^peer-watch on mini: ran `ouro up` for your c1 at .*: exit 0; ouroboros's daemon is answering again\.$/);
  time.now += 30e3;
  await w.tick();
  assert.equal(calls.filter((c) => c[1] === 'up').length, 1, 'once per request');
  await gh.close();
});

test('`peer drill` marks the KVM of this Mac, or of --mac, and --end ends it there', () => {
  const home = fs.mkdtempSync(path.join(scratchRoot, 'drill-')), config = path.join(home, 'config.json'), log = path.join(home, 'ssh.jsonl'), fake = path.join(home, 'fake-ssh.mjs'), answer = path.join(home, 'answer');
  const kvm = (n, by) => ({ watch: { by }, kvm: { endpoints: [{ label: 'lan', url: `https://192.0.2.${n}` }] } });
  fs.writeFileSync(config, JSON.stringify({ macs: { mini: kvm(7, 'not-here'), studio: kvm(8, os.hostname()) } }));
  fs.writeFileSync(fake, `import cp from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const real = cp.spawnSync;
cp.spawnSync = (cmd, args, o) => {
  if (cmd !== '/usr/bin/ssh') return real(cmd, args, o);
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify([args.at(-2), JSON.parse(o.input)]) + '\\n');
  return { status: fs.existsSync(${JSON.stringify(answer)}) ? Number(fs.readFileSync(${JSON.stringify(answer)}, 'utf8')) : 0, stdout: '', stderr: '' };
};
syncBuiltinESMExports();
`);
  const run = (...args) => { const r = spawnSync(process.execPath, ['--import', fake, BIN, 'peer', 'drill', ...args, '--json', '--why', 'a synthetic test'], { encoding: 'utf8', env: { ...process.env, HOME: home, HOUSESITTER_CONFIG: config } }); return [r.status, JSON.parse(r.stdout.trim().split('\n').at(-1))]; };
  const calls = () => { try { return fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)); } catch { return []; } };

  let [status, said] = run('no', 'key', '--mac', 'mini');
  assert.deepEqual([status, said.ok, said.kvm.mac, calls().length], [1, false, 'mini', 0]);
  assert.match(said.kvm.why, /no root key/);
  fs.mkdirSync(path.join(home, '.ssh'));
  for (const n of ['mini', 'studio']) fs.writeFileSync(path.join(home, '.ssh', `housesitter-${n}-ecdsa`), '');
  const studio = 'root@192.0.2.8', mini = 'root@192.0.2.7';
  run('own');
  run('other', '--mac', 'mini');
  run('--end');
  assert.deepEqual(calls().map(([to, d]) => [to, d.label, Date.parse(d.until) > Date.now()]), [[studio, 'own', true], [mini, 'other', true], [studio, 'other', false], [mini, 'other', false]]);

  // A mark that failed may have arrived all the same, so --end asks for it until that KVM answers.
  fs.writeFileSync(answer, '255');
  [status, said] = run('cut off', '--mac', 'mini');
  assert.deepEqual([status, said.ok], [1, false]);
  [status, said] = run('--end');
  assert.deepEqual([status, said.ok, said.kvms.map((k) => k.mac)], [1, false, ['mini']]);
  fs.rmSync(answer);
  [status, said] = run('--end');
  assert.deepEqual([status, said.kvms], [0, [{ mac: 'mini' }]]);
  [status, said] = run('--end');
  assert.deepEqual([status, said.kvms], [0, undefined]);
});

test('a planned drill: `peer drill` labels everything sent until it ends, and the watch says so when it wakes the agent', async () => {
  const { gists, gh, dir, env, time, p } = await setup();
  const e = { ...env, HOUSESITTER_CONFIG: path.join(dir, 'config.json') };
  const d = await cli(['peer', 'drill', 'battle', 'test', 'row', '9', '--minutes', '30', '--json', '--why', 'the person asked'], e);
  assert.equal(d.status, 0, d.stderr);
  const drill = JSON.parse(fs.readFileSync(path.join(dir, 'drill.json'), 'utf8'));
  assert.equal(drill.label, 'battle test row 9');
  time.now = Date.parse(drill.from) + 60e3;
  await p.send('your daemon is down', { now: true });
  const sent = () => Object.values(gists[O_TO_H]).map((c) => JSON.parse(c).text);
  assert.deepEqual(sent(), ['[planned drill: battle test row 9] your daemon is down']);
  await p.send('[planned drill: battle test row 9] already labelled', { now: true });
  assert.equal(sent()[1], '[planned drill: battle test row 9] already labelled');

  const x = fakeExec();
  const w = peerWatch({ p, dir, restartDir: path.join(scratchRoot, 'no-restart'), ouro: '/bin/ouro', bin: 'hs', exec: x.exec, clock: () => time.now, probe: async () => true });
  const [f1, c1] = hmsg('d1', '2026-11-10T12:51:50Z', 'please run ouro up');
  gists[H_TO_O][f1] = c1;
  await w.tick();
  assert.match(x.calls.at(-1)[6], /This is a planned drill \(battle test row 9\): handle it for real, but say "planned drill \(battle test row 9\)" in anything you report, and don't relay it to Ari as an incident\.$/);

  assert.equal((await cli(['peer', 'drill', '--end', '--why', 'the person asked'], e)).status, 0);
  time.now = Date.now() + 1000;
  await p.send('all clear', { now: true });
  assert.equal(sent().at(-1), 'all clear');
  const [f2, c2] = hmsg('d2', '2026-11-10T13:10:00Z', '[planned drill: row 9] a message labelled on the Comet');
  gists[H_TO_O][f2] = c2;
  await w.tick();
  assert.match(x.calls.at(-1)[6], /This is a planned drill \(row 9\)/, 'a label from the other side carries into the wake');
  const [f3, c3] = hmsg('d3', '2026-11-10T13:11:00Z', 'a real one');
  delete gists[H_TO_O][f2];
  gists[H_TO_O][f3] = c3;
  await w.tick();
  assert.doesNotMatch(x.calls.at(-1)[6], /planned drill/);
  await gh.close();
});

test('peer watch tells Housesitter and the agent, once, when a Copilot app restart fails or its job stops updating', async () => {
  const { gists, gh, dir, time, p } = await setup();
  const restartDir = fs.mkdtempSync(path.join(scratchRoot, 'restart-'));
  const x = fakeExec();
  let own = () => false;
  const w = peerWatch({ p, dir, ouro: '/bin/ouro', bin: 'hs', exec: x.exec, clock: () => time.now, probe: async () => true, restartDir, keepOpen: () => own() });
  const status = (o) => fs.writeFileSync(path.join(restartDir, 'status.json'), JSON.stringify(o));
  const sent = () => Object.values(gists[O_TO_H]).map((c) => JSON.parse(c).text).filter((t) => /Copilot app restart/.test(t));
  status({ started: '2026-11-09T12:00:00Z', updated: new Date(time.now).toISOString(), state: 'running', step: 'quit sent' });
  await w.tick();
  assert.equal(sent().length, 0, 'a running restart is left alone');
  time.now += 21 * 60000;
  await w.tick();
  assert.equal(sent().length, 1);
  assert.match(sent()[0], /stopped updating at step "quit sent" \(the job may have died\)/);
  assert.match(x.calls.at(-1)[6], /restart-copilot --status\. Then check each session with app_sessions_list/);
  assert.equal(x.calls.at(-1)[4], '--why');
  assert.match(x.calls.at(-1)[5], /restart problem/);
  await w.tick();
  assert.equal(sent().length, 1, 'told once');
  status({ started: '2026-11-09T13:00:00Z', updated: new Date(time.now).toISOString(), state: 'failed', failed: { stage: 'quit', why: 'someone is using this Mac' }, not_resumed: ['abc'] });
  await w.tick();
  assert.equal(sent().length, 2);
  assert.match(sent()[1], /failed at quit: someone is using this Mac\. Sessions not resumed: abc\./);
  for (const [i, keepOpen] of [() => true, () => { throw new Error('bad JSON'); }].entries()) {
    own = keepOpen;
    status({ started: `2026-11-09T14:0${i}:00Z`, updated: new Date(time.now).toISOString(), state: 'failed', failed: { stage: 'relaunch', why: 'x' } });
    await w.tick();
    assert.match(x.calls.at(-1)[6], /reopens its own sessions, so do not resume the others/);
    assert.doesNotMatch(x.calls.at(-1)[6], /app_sessions_resume/);
  }
  await gh.close();
});

test('housesitter peer flush names the Mac itself when the config has exactly one', async () => {
  const { gh, dir, env } = await setup();
  const e = { ...env, HOUSESITTER_CONFIG: path.join(dir, 'config.json') };
  const one = await cli(['peer', 'flush', '--why', 'the person asked'], e);
  assert.equal(one.status, 0, one.stderr);
  assert.equal(one.stdout.trim(), 'nothing queued');
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ macs: { studio: {}, laptop: {} } }));
  const two = await cli(['peer', 'flush', '--why', 'the person asked'], e);
  assert.notEqual(two.status, 0);
  assert.match(two.stdout + two.stderr, /peer flush: needs <mac>/);
  const wrong = await cli(['peer', 'flush', 'bogus', '--why', 'the person asked'], e);
  assert.match(wrong.stdout + wrong.stderr, /no Mac called "bogus".*name one of the Macs in the config: studio .*, laptop /);
  await gh.close();
});
