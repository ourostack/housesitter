import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { asked, askedOf, isPaused, live, ownerOf, partsOf, tellAsked } from '../src/asked.mjs';

const NOW = Date.parse('2026-12-29T18:00:00Z'), MIN = 60000;
const OWNER = { id: 'owner', trustLevel: 'family', kind: 'human', externalIds: [{ provider: 'local', externalId: 'ada' }] };
const ask = (o = {}) => ({ id: 'a1', status: 'asked', origin: { friendId: 'owner' }, words: 'paint the shed', createdAt: '2026-12-28T10:00:00Z', updatedAt: '2026-12-29T17:59:30Z', steps: [{ step: 'buy paint', done: true }, { step: 'paint it' }], ...o });
const task = (o = {}) => ({ id: 'j1', enabled: true, status: 'running', trust: 'family', prompt: 'Do it.\nPromise-Step: a1#2', ...o });
const all = (o = {}) => ({ asks: [ask()], tasks: [], leave: [], machine: 'm1', friends: [OWNER], ...o });
const parts = (records, more = {}) => asked(records, { now: NOW, ...more }).report.asks[0].parts;

test('whose asks they are is known only when one family member has an account here', () => {
  assert.equal(ownerOf([OWNER, { ...OWNER, id: 'agent', kind: 'agent' }, { ...OWNER, id: 'friend', trustLevel: 'friend' }, { ...OWNER, id: 'far', externalIds: [] }]), 'owner');
  assert.equal(ownerOf([OWNER, { ...OWNER, id: 'two' }]), null);
  assert.equal(asked(all({ friends: [] })).report, null);
  assert.deepEqual(asked(all({ asks: [ask({ origin: { friendId: 'guest' } })] })).report.asks, [], "another person's ask is never sent");
});

test('a job names the parts it does on lines of their own', () => {
  assert.deepEqual(partsOf('Promise-Step: a1#2\n  Promise-Step: a1#03 \nas in Promise-Step: a1#4\nPromise-Step: a1#2'), ['a1#2', 'a1#3']);
});

test('a job that will not run again has nothing', () => {
  const watch = (m) => live(task({ status: 'watching' }), { wakes: 0, max_wakes: 3, ...m });
  assert.deepEqual([live(task()), live(task({ status: 'active', next_run_ms: NOW })), watch(), watch({ wake: { reason: 'finished' } })], [true, true, true, true]);
  assert.deepEqual([live(task({ enabled: false })), live(task({ status: 'done' })), live(task({ status: 'active' })), live(task({ trust: 'stranger' })), live(task({ status: 'watching' })), watch({ ended: true }), watch({ wakes: 3 }), watch({ wake: { reason: 'expired' } })], Array(8).fill(false));
});

test('a watch that is done or past its deadline has nothing, but one that woke in time does', () => {
  const watch = (m) => live(task({ status: 'watching' }), { wakes: 0, max_wakes: 3, expires_at_ms: NOW + 1, ...m }, { now: NOW });
  assert.deepEqual([watch(), watch({ expires_at_ms: NOW, wake: { reason: 'finished' } })], [true, true]);
  assert.deepEqual([watch({ done: true }), watch({ done: true, wake: { reason: 'finished' } }), watch({ expires_at_ms: NOW })], [false, false, false]);
});

test('while the agent is paused only a job already running has a part', () => {
  const who = (t) => parts(all({ paused: true, tasks: [task(t)] }))[1].who;
  assert.deepEqual([who(), who({ status: 'active', next_run_ms: NOW + MIN })], [{ now: true, next: null }, undefined]);
  assert.deepEqual([isPaused(), isPaused({ paused: 1, at: 5 }), isPaused({ paused: 1, at: 5 }, { paused: false, at_ms: 6 }), isPaused({ paused: 0, at: 5 }, { paused: true, at_ms: 5 }), isPaused(undefined, { paused: true, at_ms: 1 })], [false, true, false, false, true]);
});

test('each part says whether it is being done now, later or by no one listed', () => {
  assert.equal(parts(all())[1].who, undefined);
  assert.deepEqual(parts(all({ tasks: [task()] }))[1], { text: 'paint it', done: false, who: { now: true, next: null }, wait: null });
  const later = task({ status: 'active', next_run_ms: NOW + MIN });
  assert.deepEqual(parts(all({ tasks: [later] }))[1].who, { now: false, next: NOW + MIN });
  assert.deepEqual(parts(all({ tasks: [task({ ...later, next_run_ms: NOW + 9 * MIN }), later, task()] }))[1].who, { now: true, next: NOW + MIN });
  assert.equal(parts(all({ tasks: [task({ ...later, machine_id: 'm2' })] }))[1].who, undefined, "another Mac's job is that Mac's to say");
});

test('a session on a card has the one open ask it keeps, and may have any of several', () => {
  const done = ask({ id: 'a5', keptBy: 'garden/shed', steps: [{ step: 'Mix', done: true }] });
  const asks = [ask({ keptBy: 'garden/shed' }), ask({ id: 'a2', keptBy: 'garden/pond' }), ask({ id: 'a3', keptBy: 'garden/pond' }), ask({ id: 'a4', keptBy: 'garden/gate' }), done, ask({ id: 'a6' })];
  const { report } = asked(all({ asks }), { now: NOW, working: new Set(['garden/shed', 'garden/pond']) });
  assert.deepEqual(report.asks.map((a) => a.working), ['this', 'several', 'several', undefined, undefined, undefined]);
  assert.ok(report.asks[0].parts.every((p) => !p.who), 'no part is said to be held');
});

test('a part another machine has is told with how long ago that machine was heard', () => {
  const part = (step, o = {}) => ({ step, now: false, next_ms: null, ...o });
  const others = [
    { id: 'm2', name: 'studio.local', heard_ms: NOW - MIN, parts: [part('a1#2', { next_ms: NOW + 2 * MIN }), part('a1#2', { now: true }), part('odd')] },
    { id: 'm3', name: '\n'.repeat(70), heard_ms: NOW, parts: [] },
    { id: 'm4', name: 'never heard', parts: [] },
    { id: 'm1', name: 'here', heard_ms: NOW, parts: [part('a1#2')] },
  ];
  const { report } = asked(all({ others }), { now: NOW });
  assert.equal(report.machine, 'm1');
  assert.deepEqual(report.others, [{ id: 'm2', name: 'studio', ago: MIN, parts: [{ ask: 'a1', part: 2, now: true, next: NOW + 2 * MIN }] }, { id: 'm3', name: 'A Mac with no name', ago: 0, parts: [] }], 'one that has nothing says so, and no name can cost the list');
  assert.equal(report.asks[0].parts[1].who, undefined, 'it is not this one that has it');
  assert.deepEqual(parts(all({ tasks: [task({ machine_id: 'm2' })] }))[1].who, { now: true, next: null }, 'it runs here since that one went quiet');
});

test('a recorded wait is independent of ownership and keeps its original start across check-ins', () => {
  const wait = { state: 'waiting', reason: 'a review', since: NOW - 120 * MIN };
  const records = all({ asks: [ask({ steps: [{ step: 'paint it', wait }] })] });
  const first = asked(records, { now: NOW });
  assert.deepEqual(first.report.asks[0].parts[0], { text: 'paint it', done: false, wait });
  assert.deepEqual(asked(records, { was: first.memory, now: NOW + MIN }).report.asks[0].parts[0].wait, wait);
  assert.deepEqual(parts({ ...records, tasks: [task({ prompt: 'Promise-Step: a1#1' })] })[0].who, { now: true, next: null });
  assert.equal(asked({ ...records, friends: [] }).report, null, 'a wait never grants an owner');
});

test('completed dependencies, unknown records and completed parts are not invented waits', () => {
  const ready = { state: 'ready', reason: 'the review finished', since: NOW - MIN };
  const unknown = { state: 'new-state', reason: 'not understood by this version', since: null };
  const records = all({ asks: [ask({ steps: [{ step: 'paint it', wait: ready }, { step: 'check it', wait: unknown }, { step: 'old part', done: true, wait: ready }, { step: 'no record' }] })] });
  const got = parts(records);
  assert.deepEqual(got[0].wait, ready);
  assert.deepEqual(got[1].wait, unknown);
  assert.equal(got[2].wait, undefined, 'a finished part has no remaining wait');
  assert.equal(got[3].wait, null, 'none is recorded');
});

test('words cut through an emoji are still text the app can read', () => {
  const long = 'x'.repeat(7999) + '😀', wait = { state: 'waiting', reason: long, since: null };
  const [{ words, parts: [part] }] = asked(all({ asks: [ask({ words: long, steps: [{ step: long, wait }] })] }), { now: NOW }).report.asks;
  for (const s of [words, part.text, part.wait.reason]) assert.ok(s.length === 8000 && s.isWellFormed());
});

test('a malformed optional wait does not hide other asks or approvals', () => {
  const ready = { state: 'ready', reason: 'the review finished', since: NOW - MIN };
  for (const wait of [{}, false, [], { ...ready, reason: '' }, { ...ready, reason: ' '.repeat(8000) + 'review' }, { ...ready, since: 'yesterday' }, { ...ready, since: -1 }]) {
    const asks = [ask({ steps: [{ step: 'paint it', wait }] }), ask({ id: 'a2', steps: [{ step: 'check it', wait: ready }] })];
    const leave = [{ id: 'l1', expires_at_ms: NOW + MIN, tool_call: { name: 'shell' } }];
    const report = asked(all({ asks, leave }), { now: NOW }).report;
    assert.equal(report.asks[0].parts[0].wait, undefined);
    assert.deepEqual(report.asks[1].parts[0].wait, ready);
    assert.deepEqual(report.leave, [{ id: 'l1', tool: 'shell', until: NOW + MIN }]);
  }
});

test('a part has a time only when it was seen to finish, and else the latest it can have been', () => {
  const before = all({ asks: [ask({ steps: [{ step: 'buy paint' }, { step: 'paint it' }] })] }), at = Date.parse(ask().updatedAt);
  const look = (ago) => ({ was: asked(before, { now: NOW - ago }).memory });
  assert.deepEqual(parts(all())[0], { text: 'buy paint', done: true, by: at }, 'never looked before');
  assert.deepEqual(parts(all(), look(MIN))[0], { text: 'buy paint', done: true, at });
  assert.deepEqual(parts(all(), look(60 * MIN))[0], { text: 'buy paint', done: true, by: at }, 'asleep in between');
  const seen = asked(all(), { now: NOW, ...look(MIN) }).memory;
  assert.equal(parts(all({ asks: [ask({ updatedAt: '2026-12-29T18:30:00Z' })] }), { was: seen, now: NOW + 31 * MIN })[0].at, at, 'a later change to the ask is not a later finish');
});

test('leave that has run out or was answered is not waiting', () => {
  const leave = [{ id: 'l1', expires_at_ms: NOW + MIN, tool_call: { name: 'shell' } }, { id: 'l2', expires_at_ms: NOW - 1 }, { id: 'l3', stage: 'approved', expires_at_ms: NOW + MIN }];
  assert.deepEqual(asked(all({ leave }), { now: NOW }).report.leave, [{ id: 'l1', tool: 'shell', until: NOW + MIN }]);
});

test("it is read from ouro's own database and the newest card of the agent's desks", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-asked-')), bundle = path.join(home, 'AgentBundles', 'ada.ouro'), file = path.join(home, 'seen.json');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const put = (f, text) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
  const card = (desk, status, updated) => put(path.join(desk, 'garden', 'shed', 'task.md'), `---\nstatus: ${status}\nupdated: ${updated}\n---\nstatus: done\n`);
  put(path.join(bundle, 'agent.json'), JSON.stringify({ desks: { own: '~/desk' } }));
  put(path.join(bundle, 'friends', 'o.json'), JSON.stringify(OWNER));
  card(path.join(bundle, 'desk'), 'processing', '2026-12-28T10:00:00Z');
  card(path.join(home, 'desk'), 'collaborating', '2026-12-29T10:00:00Z');
  await assert.rejects(askedOf('ada', file, { home }), 'no database is not the same as nothing asked');
  fs.mkdirSync(path.join(bundle, 'state'));
  const sql = (v) => `'${JSON.stringify(v).replaceAll("'", "''")}'`;
  const made = spawnSync('/usr/bin/sqlite3', [path.join(bundle, 'state', 'ouro.db'), `create table obligations (body); create table scheduled_tasks (id, body); create table arc_records (kind, id, body); create table approvals (body); create table runtime_blobs (key, body); create table control_flags (name, value, changed_at_ms);
insert into obligations values (${sql(ask({ keptBy: 'garden/shed', words: "it's\ntwo lines" }))}), (${sql(ask({ id: 'old', status: 'done' }))});
insert into scheduled_tasks values ('j1', ${sql(task({ status: 'watching', machine_id: 'm1' }))}), ('j2', ${sql(task({ status: 'active', next_run_ms: NOW + MIN, machine_id: 'm2' }))});
insert into arc_records values ('job_monitors', 'j1', '{"wakes":0,"max_wakes":2}'), ('copies_parts', 'm2', '{"name":"studio","heard_ms":${NOW - MIN},"parts":[{"step":"a1#2","now":true,"next_ms":null}]}');
insert into runtime_blobs values ('machine', '"m1"');`], { encoding: 'utf8' });
  assert.equal(made.stderr, '');
  const { asks, others } = await askedOf('ada', file, { home, now: NOW });
  assert.deepEqual(others, [{ id: 'm2', name: 'studio', ago: MIN, parts: [{ ask: 'a1', part: 2, now: true, next: null }] }]);
  assert.deepEqual(asks.map((a) => [a.id, a.words, a.waits, a.parts[1].who]), [['a1', "it's\ntwo lines", true, { now: false, next: null }]]);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).looked, NOW);
  put(path.join(bundle, 'state', 'pause.json'), '{"paused":true,"at_ms":1}');
  assert.equal((await askedOf('ada', file, { home, now: NOW })).asks[0].parts[1].who, undefined, 'paused beside the database');
  // A desk whose Git can't answer: its last answer counts, and without one the list is still told.
  t.mock.method(console, 'error', () => {});
  const sessions = path.join(home, 'seen-sessions.json'), now = async () => (await askedOf('ada', file, { home, now: NOW })).asks.map((a) => a.working);
  fs.mkdirSync(path.join(home, 'desk', '.git'));
  put(sessions, JSON.stringify({ [path.join(home, 'desk')]: { s1: { card: 'garden/shed', at: NOW - MIN } } }));
  assert.deepEqual(await now(), ['this']);
  put(sessions, JSON.stringify({ [path.join(home, 'desk')]: { s1: null } }));
  assert.deepEqual(await now(), [undefined], 'a file that says nonsense');
  fs.rmSync(sessions);
  fs.mkdirSync(sessions);
  assert.deepEqual(await now(), [undefined], 'a file that cannot be written');
});

test("only a KVM of the owner's own is told", async () => {
  const went = [];
  const fetchFn = async (url, o) => { went.push([new URL(url).hostname, JSON.parse(o.body)]); return { ok: true }; };
  assert.deepEqual(await tellAsked([{ kvm: 'mine', ok: true, asked: true }, { kvm: 'older', ok: true }, { kvm: 'down', ok: false, asked: true }], { asks: [] }, { fetchFn }), [{ kvm: 'mine', ok: true }]);
  assert.deepEqual(went, [['mine', { asks: [] }]]);
});
