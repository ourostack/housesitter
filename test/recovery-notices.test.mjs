import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const source = (name) => process.env.RELEASE_PACKAGE ? pathToFileURL(path.join(process.env.RELEASE_PACKAGE, 'src', name)) : new URL(`../src/${name}`, import.meta.url);
const { EVERY_MS, pass } = await import(source('agent-health.mjs'));
const { hasIt, receiptOrder, tellOfSilence } = await import(source('check-in.mjs'));
const { realTell, startTurn } = await import(source('recovery.mjs'));

function receiver(t, { local = true } = {}) {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: Date.parse('2026-12-29T12:00:00Z') });
  const home = fs.mkdtempSync(path.join(process.env.TMPDIR, 'notice-'));
  const state = path.join(home, 'state');
  if (local) {
    const db = path.join(home, 'AgentBundles', 'test-agent.ouro', 'state', 'ouro.db');
    fs.mkdirSync(path.dirname(db), { recursive: true });
    fs.writeFileSync(db, '');
  }
  process.env.HOUSESITTER_OURO = path.join(home, 'fictional-ouro');
  t.after(() => { delete process.env.HOUSESITTER_OURO; });
  const attempts = [], delivered = [], finished = [], journal = new Set();
  const f = { home, state, attempts, delivered, finished, journal, bad: true, accept: true, receipt: 'matching', delay: 0, exit: null,
    messageResult: { code: 1, stderr: 'test-agent runs on ouro-v2' }, messageCalls: 0 };
  f.admit = (key) => {
    if (!journal.has(key)) { journal.add(key); delivered.push(attempts.find((a) => a.key === key)); }
  };
  const spawn = (file, argv, { stdio }) => {
    assert.equal(file, path.join(home, '.local', 'bin', 'ouro-v2'));
    const key = argv[argv.indexOf('--inbound-key') + 1];
    const text = argv[argv.indexOf('--message') + 1];
    assert.ok(argv.includes('--inbound-key') && key);
    assert.ok(argv.includes('--why'));
    attempts.push({ key, text, session: argv[argv.indexOf('--session') + 1] });
    f.onAttempt?.();
    const child = Object.assign(new EventEmitter(), { unref() {} });
    if (f.accept) setTimeout(() => f.admit(key), f.delay);
    // The real receiver accepts before running the turn. Its eventual reply is not a receipt.
    setTimeout(() => { finished.push(key); child.emit('exit', 1); }, 180000);
    if (f.exit !== null) {
      if (stdio[1] !== 'ignore') fs.writeSync(stdio[1], 'purple walrus\n');
      setTimeout(() => child.emit('exit', f.exit), 1);
    }
    return child;
  };
  f.tell = () => realTell({ home, state, agent: 'test-agent',
    messageRun: async () => { f.messageCalls++; return f.messageResult; },
    turn: (opts) => startTurn({ ...opts, spawn }),
    order: (keys) => receiptOrder('test-agent', keys, { home, run: () => ({
      status: f.orderUnreadable ? 1 : 0,
      stdout: [...journal].filter((key) => keys.includes(key)).join('\n'),
    }) }),
    has: (key) => {
      if (f.receipt === 'throws') throw new Error('purple walrus');
      if (f.receipt === 'truthy') return '1';
      return hasIt('test-agent', key, { home, run: () => ({
        status: f.receipt === 'read-error' ? 1 : 0,
        stdout: f.receipt === 'read-error' || (f.receipt === 'matching' && journal.has(key)) ? '1\n' : '',
      }) });
    },
  });
  f.settle = async (pending, ms = 500) => {
    await new Promise(setImmediate);
    t.mock.timers.tick(ms);
    return pending;
  };
  f.send = (text = 'synthetic notice', opts, ms) => f.settle(f.tell()(text, opts), ms);
  f.pass = (ms) => f.settle(pass({ state, now: Date.now(), host: 'test-host',
    check: async () => f.agents || [{ label: 'test-job', state: f.bad ? 'failing' : 'ok', why: f.bad ? 'not loaded' : 'running' }],
    tell: f.tell(),
  }), ms);
  f.advance = (ms = EVERY_MS) => t.mock.timers.tick(ms);
  f.logs = () => fs.existsSync(path.join(state, 'told.log')) ? fs.readFileSync(path.join(state, 'told.log'), 'utf8').trim().split('\n').map(JSON.parse) : [];
  return f;
}

test('health notices count acceptance before a three-minute reply: one failure, one recovery, then a new failure', async (t) => {
  const f = receiver(t);
  await f.pass();
  f.advance();
  await f.pass();
  assert.equal(f.finished.length, 0, 'acceptance, not a reply, completes the send');
  assert.deepEqual(f.logs().map((r) => r.ok), [true]);
  for (let i = 0; i < 2; i++) { f.advance(); await f.pass(); }
  assert.equal(f.delivered.length, 1, 'successive passes beyond the reply limit do not send again');
  assert.equal(f.finished.length, 1);
  f.bad = false;
  f.advance(); await f.pass();
  f.advance(); await f.pass();
  assert.equal(f.delivered.length, 2);
  assert.match(f.delivered[1].text, /healthy again/);
  f.bad = true;
  f.advance(); await f.pass();
  f.advance(); await f.pass();
  assert.equal(f.delivered.length, 3);
  assert.equal(f.delivered[2].text, f.delivered[0].text);
  assert.equal(new Set(f.attempts.map((a) => a.key)).size, 3);
  assert.deepEqual(f.logs().map((r) => r.ok), [true, true, true]);
  assert.equal(f.messageCalls, 0, 'known v2 never starts an unkeyed ouro msg');
});

test('an unaccepted health notice retries the same saved identity and still announces recovery', async (t) => {
  const f = receiver(t);
  f.accept = false;
  await f.pass();
  f.advance(); await f.pass(60000);
  assert.equal(f.delivered.length, 0);
  assert.deepEqual(f.logs().map((r) => r.ok), [false]);
  assert.match(f.logs()[0].error, /no receipt/);
  const saved = JSON.parse(fs.readFileSync(path.join(f.state, 'agents.json')));
  assert.equal(saved.notice.key, f.attempts[0].key);
  f.accept = true;
  f.advance(); await f.pass();
  assert.equal(f.attempts[1].key, f.attempts[0].key);
  assert.equal(f.delivered.length, 1);
  f.bad = false;
  f.advance(); await f.pass();
  assert.equal(f.delivered.length, 2);
  assert.match(f.delivered[1].text, /healthy again/);
});

test('a late acceptance after an unknown outcome is recognized without sending a second copy', async (t) => {
  const f = receiver(t);
  f.delay = 70000;
  assert.equal((await f.send('late notice', undefined, 60000)).ok, false);
  f.advance(10001);
  assert.equal(f.delivered.length, 1);
  assert.equal((await f.send('late notice')).ok, true);
  assert.equal(f.attempts.length, 1);
  assert.deepEqual(f.logs().map((r) => r.ok), [false, true]);
  f.delay = 0;
  assert.equal((await f.send('late notice')).ok, true, 'a new identical notice after confirmed delivery is new work');
  assert.equal(f.delivered.length, 2);
  assert.notEqual(f.delivered[0].key, f.delivered[1].key);
});

test('unknown, failed, truthy and empty acknowledgements never count as a sent notice', async (t) => {
  const f = receiver(t);
  for (const receipt of ['missing', 'read-error', 'truthy', 'throws']) {
    f.receipt = receipt;
    f.exit = 0;
    const result = await f.send(`notice ${receipt}`);
    assert.equal(result.ok, false, receipt);
    assert.ok(result.error.length > 0);
    assert.equal(f.logs().at(-1).ok, false);
    assert.ok(f.logs().at(-1).error.length > 0);
  }
});

test('private pending notices keep neither their words nor a repeated reply or error', async (t) => {
  const f = receiver(t);
  f.receipt = 'missing';
  f.exit = 3;
  assert.equal((await f.send('purple walrus', { logged: 'private notice omitted' })).ok, false);
  f.receipt = 'matching';
  assert.equal((await f.send('purple walrus', { logged: 'private notice omitted' })).ok, true);
  assert.equal(f.delivered.length, 1);
  assert.equal(f.attempts.length, 1, 'the matching receipt is checked before starting a retry');
  assert.equal(f.attempts[0].session, 'housesitter-private');
  const kept = fs.readdirSync(f.state, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile()).map((entry) => fs.readFileSync(path.join(entry.parentPath, entry.name), 'utf8')).join('\n');
  assert.doesNotMatch(kept, /walrus/);
  assert.match(kept, /private notice omitted/);
  assert.equal(fs.existsSync(path.join(f.state, 'told-replies.log')), false);
});

test('legacy transport keeps queue success, reports timeouts and never falls back after an ambiguous timeout', async (t) => {
  const f = receiver(t, { local: false });
  f.messageResult = { code: 0, stderr: '' };
  assert.deepEqual(await f.send(), { ok: true, error: null });
  for (const result of [{ code: 1, stderr: '' }, { code: 1, stderr: 'runs on ouro-v2', timedOut: true }]) {
    f.messageResult = result;
    assert.equal((await f.send()).ok, false);
    assert.ok(f.logs().at(-1).error.length > 0);
  }
  assert.equal(f.attempts.length, 0);
  f.messageResult = { code: 1, stderr: 'runs on ouro-v2' };
  assert.equal((await f.send()).ok, true);
  assert.equal(f.delivered.length, 1);
});

test('a late health receipt is reconciled on the healthy pass and followed by one recovery', async (t) => {
  const f = receiver(t);
  f.delay = 70000;
  await f.pass();
  f.advance(); await f.pass(60000);
  f.advance();
  f.bad = false;
  f.delay = 0;
  await f.pass();
  f.advance(); await f.pass();
  assert.equal(f.delivered.length, 2);
  assert.match(f.delivered[1].text, /healthy again/);
});

test('an unconfirmed health episode cannot lend its old key to a later failure', async (t) => {
  const f = receiver(t);
  f.accept = false;
  await f.pass();
  f.advance(); await f.pass(60000);
  const old = f.attempts[0].key;
  f.bad = false;
  f.advance(); await f.pass();
  f.journal.add(old);
  f.accept = true;
  f.bad = true;
  f.advance(); await f.pass();
  f.advance(); await f.pass();
  assert.equal(f.attempts.length, 2);
  assert.notEqual(f.attempts[1].key, old);
});

test('a retired failure accepted after the first healthy pass still gets a recovery without a stale resend', async (t) => {
  const f = receiver(t);
  f.delay = 20 * 60000;
  await f.pass();
  f.advance(); await f.pass(60000);
  f.bad = false;
  f.advance(); await f.pass();
  assert.equal(f.attempts.length, 1);
  f.advance(20 * 60000);
  f.delay = 0;
  await f.pass();
  f.advance(); await f.pass();
  assert.equal(f.attempts.length, 2);
  assert.equal(f.delivered.length, 2);
  assert.match(f.delivered[1].text, /healthy again/);
});

test('a late receipt for an earlier recovery cannot erase a newly reported failure', async (t) => {
  const f = receiver(t);
  await f.pass();
  f.advance(); await f.pass();
  f.bad = false;
  f.accept = false;
  f.advance(); await f.pass(60000);
  const recovery = f.attempts[1].key;
  f.bad = true;
  f.accept = true;
  f.advance(); await f.pass();
  f.advance(); await f.pass();
  f.journal.add(recovery);
  f.advance(); await f.pass();
  assert.equal(f.delivered.length, 2);
  f.bad = false;
  f.advance(); await f.pass();
  assert.equal(f.delivered.length, 3);
  assert.match(f.delivered[2].text, /healthy again/);
});

test('an outage keeps its notice identity when retry wording reports a different age', async (t) => {
  const f = receiver(t);
  f.receipt = 'missing';
  f.exit = 0;
  const since = Date.now() - 10 * 60000;
  const kvms = [{ kvm: 'observer.example.ts.net', silent: [{ name: 'Test Mac', silent: { kvm: 'silent.example.ts.net', since } }] }];
  const first = await f.settle(tellOfSilence(kvms, {}, f.tell()));
  assert.deepEqual(first, {});
  f.receipt = 'matching';
  f.advance(60000);
  const second = await f.settle(tellOfSilence(kvms, first, f.tell()));
  assert.deepEqual(second, { 'silent.example.ts.net': 'Test Mac' });
  assert.equal(f.delivered.length, 1);
});

test('private legacy success discards stderr, and whitespace failures always give a reason', async (t) => {
  const f = receiver(t, { local: false });
  f.messageResult = { code: 0, stderr: 'purple walrus' };
  assert.equal((await f.send('purple walrus', { logged: 'private notice omitted' })).ok, true);
  assert.doesNotMatch(JSON.stringify(f.logs()), /walrus/);
  f.messageResult = { code: 1, stderr: ' \n\t' };
  assert.ok((await f.send()).error.trim().length);
  assert.ok(f.logs().at(-1).error.trim().length);
});

test('obsolete pending notices do not prevent an unrelated notice reaching a recovered receiver', async (t) => {
  const f = receiver(t);
  const dir = path.join(f.state, 'pending-notices');
  fs.mkdirSync(dir, { recursive: true });
  for (let i = 0; i < 256; i++) fs.writeFileSync(path.join(dir, i.toString(16).padStart(64, '0')), `housesitter-notice:${String(i).padStart(36, '0')}`);
  assert.equal((await f.send('new notice after recovery')).ok, true);
  assert.equal(f.delivered.length, 1);
});

test('pre-receipt health state still reports a new failure when the previous recovery was never received', async (t) => {
  const f = receiver(t);
  fs.mkdirSync(f.state);
  fs.writeFileSync(path.join(f.state, 'agents.json'), JSON.stringify({
    checked_at: new Date(Date.now() - EVERY_MS).toISOString(),
    told: 'test-job', agents: [{ label: 'test-job', state: 'failing', why: 'not loaded' }],
  }));
  await f.pass();
  assert.equal(f.attempts.length, 0, 'upgrading must not repeat the ongoing reported failure');
  f.bad = false;
  f.accept = false;
  f.advance(); await f.pass(60000);
  f.bad = true;
  f.accept = true;
  f.advance(); await f.pass();
  f.advance(); await f.pass();
  assert.equal(f.delivered.length, 1);
  assert.match(f.delivered[0].text, /is failing/);
});

test('a late KVM-silence receipt gets one recovery even when the next observation already answers', async (t) => {
  const f = receiver(t);
  f.receipt = 'missing';
  f.exit = 0;
  const kvm = 'silent.example.ts.net';
  const rows = [{ kvm: 'observer.example.ts.net', silent: [{ name: 'Test Mac', silent: { kvm, since: Date.now() - 600000 } }] }];
  const pending = await f.settle(tellOfSilence(rows, {}, f.tell()));
  f.receipt = 'matching';
  f.advance();
  const answers = [{ kvm, mac: { name: 'Test Mac' } }];
  const recovered = await f.settle(tellOfSilence(answers, pending, f.tell()));
  assert.deepEqual(recovered, {});
  assert.equal(f.delivered.length, 2);
  assert.match(f.delivered[1].text, /answers again/);
  await f.settle(tellOfSilence(answers, recovered, f.tell()));
  assert.equal(f.delivered.length, 2);
  assert.ok(f.logs().some((row) => row.ok && row.inboundKey === f.attempts[0].key));
});

for (const staleLast of [true, false]) test(`colliding receipts leave one recovery after the last failure (stale failure ${staleLast ? 'last' : 'first'})`, async (t) => {
  const f = receiver(t);
  f.accept = false;
  await f.pass();
  f.advance(); await f.pass(60000);
  const first = f.attempts[0].key;
  f.bad = false;
  f.advance(); await f.pass();
  f.bad = true;
  f.accept = true;
  f.advance(); await f.pass();
  f.advance(); await f.pass();
  f.bad = false;
  f.accept = false;
  f.advance(); await f.pass(60000);
  for (const key of staleLast ? [f.attempts[2].key, first] : [first, f.attempts[2].key]) f.admit(key);
  assert.match(f.delivered.at(-1).text, staleLast ? /is failing/ : /healthy again/);
  f.accept = true;
  f.advance(); await f.pass();
  assert.equal(f.delivered.length, staleLast ? 4 : 3);
  assert.match(f.delivered.at(-1).text, /healthy again/);
  f.advance(); await f.pass();
  assert.equal(f.delivered.length, staleLast ? 4 : 3);
});

test('colliding receipt checks wait rather than guessing an unreadable acceptance order', async (t) => {
  const f = receiver(t);
  f.accept = false;
  await f.pass();
  f.advance(); await f.pass(60000);
  const first = f.attempts[0].key;
  f.bad = false;
  f.advance(); await f.pass();
  f.bad = true;
  f.accept = true;
  f.advance(); await f.pass();
  f.advance(); await f.pass();
  f.bad = false;
  f.accept = false;
  f.advance(); await f.pass(60000);
  f.admit(f.attempts[2].key);
  f.admit(first);
  f.orderUnreadable = true;
  f.accept = true;
  f.advance(); await f.pass();
  assert.equal(f.delivered.length, 3);
  assert.match(f.logs().at(-1).error, /could not establish receipt order/);
  const waiting = JSON.parse(fs.readFileSync(path.join(f.state, 'agents.json')));
  assert.ok([waiting.notice, ...waiting.unconfirmed].some((notice) => notice?.key === f.attempts[2].key));
  assert.ok(waiting.unconfirmed.some((notice) => notice.key === first));
  f.orderUnreadable = false;
  f.advance(); await f.pass();
  assert.equal(f.delivered.length, 4);
  assert.match(f.delivered.at(-1).text, /healthy again/);
  f.advance(); await f.pass();
  assert.equal(f.delivered.length, 4);
});

for (const staleLast of [true, false]) test(`receipt order spans a recovery handoff (stale failure ${staleLast ? 'last' : 'first'})`, async (t) => {
  const f = receiver(t);
  f.accept = false;
  await f.pass();
  f.advance(); await f.pass(60000);
  const first = f.attempts[0].key;
  f.bad = false;
  f.advance(); await f.pass();
  f.bad = true;
  f.accept = true;
  f.advance(); await f.pass();
  f.advance(); await f.pass();
  f.bad = false;
  f.onAttempt = () => staleLast ? setTimeout(() => f.admit(first), 250) : f.admit(first);
  f.advance(); await f.pass();
  f.onAttempt = null;
  assert.equal(f.delivered.length, 3);
  f.advance(); await f.pass();
  assert.equal(f.delivered.length, staleLast ? 4 : 3);
  assert.match(f.delivered.at(-1).text, /healthy again/);
  f.advance(); await f.pass();
  assert.equal(f.delivered.length, staleLast ? 4 : 3);
});

for (const mode of ['immediate', 'late', 'retired-late']) test(`unknown historical receipt order cannot block a current failure and recovery (${mode} acceptance)`, async (t) => {
  const late = mode !== 'immediate';
  const f = receiver(t);
  f.accept = false;
  await f.pass();
  f.advance(); await f.pass(60000);
  const first = f.attempts[0].key;
  f.bad = false;
  f.advance(); await f.pass();
  f.bad = true;
  f.accept = true;
  f.advance(); await f.pass();
  f.advance(); await f.pass();
  f.bad = false;
  f.accept = false;
  f.advance(); await f.pass(60000);
  f.admit(f.attempts[2].key);
  f.admit(first);
  f.orderUnreadable = true;
  f.accept = true;
  f.advance(); await f.pass();
  f.bad = true;
  f.advance(); await f.pass();
  f.accept = !late;
  f.advance(); await f.pass(late ? 60000 : 500);
  if (late) {
    const current = f.attempts.at(-1).key;
    if (mode === 'retired-late') {
      const a = { label: 'test-job', state: 'failing', why: 'not loaded' };
      f.agents = [a, { ...a, label: 'second-job' }];
      for (let i = 0; i < 2; i++) { f.advance(); await f.pass(60000); }
      f.agents = [a];
    }
    f.admit(current);
    f.accept = true;
  }
  const attempts = f.attempts.length;
  for (let i = 0; i < 2; i++) { f.advance(); await f.pass(); }
  assert.equal(f.attempts.length, attempts, 'an accepted current episode is not attempted again');
  assert.equal(f.delivered.length, 4);
  assert.match(f.delivered.at(-1).text, /is failing/);
  f.agents = null;
  f.bad = false;
  f.advance(); await f.pass();
  assert.equal(f.delivered.length, 5);
  assert.match(f.delivered.at(-1).text, /healthy again/);
  f.orderUnreadable = false;
  for (let i = 0; i < 2; i++) { f.advance(); await f.pass(); }
  assert.equal(f.delivered.length, 5);
});

test('receipt ordering reads insertion order from a disposable SQLite journal and rejects incomplete or failed reads', async (t) => {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('create table inbound_journal (seq integer primary key autoincrement, idempotency_key text not null unique, transport text not null, payload text not null check (json_valid(payload)), received_at_ms integer not null)');
  const keys = ["notice:'first", 'notice:second'];
  const insert = db.prepare("insert into inbound_journal (idempotency_key, transport, payload, received_at_ms) values (?, 'synthetic', '{}', 1)");
  for (const key of keys) insert.run(key);
  const run = (bin, argv) => {
    assert.equal(bin, '/usr/bin/sqlite3');
    assert.equal(argv[0], '-readonly');
    return { status: 0, stdout: db.prepare(argv.at(-1)).all().map((row) => row.idempotency_key).join('\n') };
  };
  assert.deepEqual(receiptOrder('test-agent', [...keys].reverse(), { run }), keys);
  assert.equal(receiptOrder('test-agent', [...keys, 'missing'], { run }), null);
  assert.equal(receiptOrder('test-agent', keys, { run: () => ({ status: 1, stdout: keys.join('\n') }) }), null);
  assert.equal(receiptOrder('test-agent', keys, { run: () => ({ status: 0, stdout: `${keys[0]}\n${keys[0]}` }) }), null);
});

test('a healthy interval saved before upgrade distinguishes a new failure from the old undelivered recovery', async (t) => {
  const f = receiver(t);
  fs.mkdirSync(f.state);
  fs.writeFileSync(path.join(f.state, 'agents.json'), JSON.stringify({
    checked_at: new Date(Date.now() - EVERY_MS).toISOString(),
    told: 'test-job', agents: [{ label: 'test-job', state: 'ok', why: 'running' }],
  }));
  await f.pass();
  f.advance(); await f.pass();
  assert.equal(f.delivered.length, 1);
  assert.match(f.delivered[0].text, /is failing/);
  assert.equal(f.logs().filter((row) => row.ok && /is failing/.test(row.text)).length, 1);
  f.bad = false;
  f.advance(); await f.pass();
  f.advance(); await f.pass();
  assert.equal(f.delivered.length, 2);
  assert.match(f.delivered[1].text, /healthy again/);
});

test('a legacy reported Shepherd row remains deduplicated while the installer is adding it', async (t) => {
  const f = receiver(t);
  const missing = { label: 'bot.ouro.shepherd', state: 'failing', why: 'not installed', missing: true, runs: null };
  fs.mkdirSync(f.state);
  fs.writeFileSync(path.join(f.state, 'agents.json'), JSON.stringify({
    checked_at: new Date(Date.now() - EVERY_MS).toISOString(), told: missing.label, agents: [missing],
  }));
  for (const row of [{ ...missing, no_answer: true }, { ...missing, no_answer: true }, missing, missing]) {
    f.agents = [row];
    await f.pass();
    f.advance();
  }
  assert.equal(f.attempts.length, 0);
  f.agents = [{ label: missing.label, state: 'ok', why: 'running' }];
  await f.pass();
  f.agents = [missing];
  f.advance(); await f.pass();
  f.advance(); await f.pass();
  assert.equal(f.delivered.length, 2);
  assert.match(f.delivered[0].text, /healthy again/);
  assert.match(f.delivered[1].text, /is failing/);
});
