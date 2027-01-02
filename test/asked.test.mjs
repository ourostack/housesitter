import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { asked, askedOf, ownerOf, tellAsked } from '../src/asked.mjs';
import { asksOn, liveCards } from '../src/card-asks.mjs';

const NOW = Date.parse('2026-12-29T18:00:00Z'), MIN = 60000, CHANGED = '2026-12-29T17:59:30Z';
const OWNER = { id: 'owner', name: 'Ada', trustLevel: 'family', kind: 'human', externalIds: [{ provider: 'local', externalId: 'ada' }] };
const entry = (words, parts = ['[ ] paint it'], by = 'Ada') => [`- **28 December 2026, 10:05am Seattle, ${by}:** "${words}" (m1)`, ...parts.map((p) => `  - ${p}`)].join('\n');
const card = (asks, { card = 'garden/shed', status = 'processing', updated = CHANGED } = {}) => ({ card, text: `---\nstatus: ${status}\nupdated: '${updated}'\n---\n\n# Shed\n\n## Asked for\n\n${[asks].flat().join('\n')}\n\n## Scope\n\n- [ ] not a part\n` });
const SHED = entry('paint the shed', ['[x] buy paint', '[ ] paint it']);
const all = (o = {}) => ({ cards: [card(SHED)], leave: [], friends: [OWNER], host: 'home.local', ...o });
const told = (records, more = {}) => asked(records, { now: NOW, ...more }).report;
const parts = (records, more) => told(records, more).asks[0].parts;
const on = (where, ...hosts) => new Map([[where, hosts.map((host, i) => ({ host, at: NOW - (i + 1) * MIN }))]]);

test('whose asks they are is known only when one family member has an account here', () => {
  assert.equal(ownerOf([OWNER, { ...OWNER, id: 'agent', kind: 'agent' }, { ...OWNER, id: 'friend', trustLevel: 'friend' }, { ...OWNER, id: 'far', externalIds: [] }]), OWNER);
  assert.equal(ownerOf([OWNER, { ...OWNER, id: 'two' }]), null);
  assert.equal(told(all({ friends: [] })), null);
});

test("only the owner's own asks are sent, by a name that nobody else the agent knows has", () => {
  const cards = [card([entry('mine'), entry('a promise', [], 'Birch promised Ada'), entry('a guest', [], 'Sam'), entry('full', [], 'ada lovelace')])];
  const words = (...friends) => told(all({ cards, friends })).asks.map((a) => a.words);
  const full = { ...OWNER, name: 'Ada Lovelace' }, other = { id: 'o', kind: 'human', trustLevel: 'friend', name: 'Ada' };
  assert.deepEqual([words(OWNER), words(full), words(full, other), words(OWNER, other)], [['mine'], ['mine', 'full'], ['full'], []]);
  assert.deepEqual(words(OWNER, { ...other, trustLevel: 'stranger' }), ['mine'], 'a passing stranger of that name asks for nothing');
});

test('who asked is found also when the card says where they did, and a promise to them is not theirs', () => {
  const by = (head) => asksOn(card(`- **${head}:** "x"`)).asks[0].by;
  assert.deepEqual(['1 January 2027, 4:48pm Seattle, Ada, iMessage', '1 January 2027, 4:48pm, Ada', '1 January 2027, Ada, by mail', '1 January 2027, 5pm Seattle, Ada', '1 January 2027, about 17:40, Ada', '1 January 2027, evening, Ada', 'nobody knows when, Ada'].map(by), Array(7).fill('Ada'));
  assert.equal(by('1 January 2027, 4:48pm Seattle, Birch promised Ada, by mail'), 'Birch promised Ada');
});

test('a card says what was asked, when, and each part without the notes agents keep behind it', () => {
  const said = ['- **28 December 2026, 10:05am Seattle, Ada:** "say "hi" (twice)" (m1, step 2; more on garden/pond)', '  - [ ] Ring the bell (soon) (`ring-it`) (checked 2026-12-29: no)', '    - [X] Find the bell', '  - Done: buy a bell', 'Other text', '  - [ ] not its part', '- **nobody knows when, Ada:** no quotes', '  on two lines'].join('\n');
  const { status, asks } = asksOn(card(said));
  assert.equal(status, 'processing');
  assert.deepEqual(asks.map(({ id, ...a }) => a), [
    { by: 'Ada', asked: new Date(2026, 11, 28, 10, 5).getTime(), words: 'say "hi" (twice)', parts: [{ text: 'Ring the bell (soon)', done: false }, { text: 'Find the bell', done: true }, { text: 'buy a bell', done: true }] },
    { by: 'Ada', asked: null, words: 'no quotes\non two lines', parts: [] },
  ]);
  const id = (o) => asksOn(card(entry('x', ['[x] a']), o)).asks[0].id;
  assert.equal(id(), asksOn(card(entry('x', ['[ ] a', '[ ] b']), { status: 'paused', updated: '' })).asks[0].id, 'it stays the same thing on every Mac while its parts change');
  assert.notEqual(id(), id({ card: 'garden/pond' }));
});

test('what ouroboros moved to a card from its older records is told once, until it ended', () => {
  const moved = (title, id, more = '') => `## ${title}\n\n> dig a pond\n> for frogs\n\n- Who: Ada\n- When: 2026-12-27T02:42:24Z\n${more}- Old record: \`${id}\`\n\nThe parts, in the words they were written down in:\n\n- \`dig\`: dig it (also \`garden/dig#dig\`). done by Sam | Kim\n- \`frogs\`: find frogs\n`;
  const text = `---\nstatus: processing\nupdated: '${CHANGED}'\n---\n\n## Steps\n\n| Step | Depends on | Repo | State | Evidence |\n|---|---|---|---|---|\n| dig | — | — | delivered | done by Sam \\| Kim |\n| frogs | — | — | pending | — |\n\n`;
  const all = `${text}${moved('The ask', 'r1')}\n${moved('Asked earlier: dig', 'r2', '- How it ended: kept\n')}\n${moved('Asked earlier: dig', 'r3')}\n## Asked for\n\n${SHED.replace('(m1)', '(r3)')}\n`;
  for (const said of [all, all.replaceAll('\n', '\r\n')]) {
    const { asks } = asksOn({ card: 'garden/pond', text: said });
    assert.deepEqual(asks.map((a) => a.words), ['paint the shed', 'dig a pond\nfor frogs']);
    assert.deepEqual([asks[1].by, asks[1].asked, asks[1].parts], ['Ada', Date.parse('2026-12-27T02:42:24Z'), [{ text: 'dig it', done: true }, { text: 'find frogs', done: false }]]);
  }
});

test('an ask that was moved without its words, or that the person was never told the end of, is still told', () => {
  const section = (title, id, more, ...parts) => `## Asked earlier: ${title}\n\n- Who: Ada\n- When: 2026-12-27T02:42:24Z\n${more}- Old record: \`${id}\`\n\n${parts.map((p) => `- ${p}\n`).join('')}\n`;
  const note = "The work is done, so don't do it again; if you have told them since, this is done too.";
  const text = `## Steps\n\n| Step | Depends on | Repo | State | Evidence |\n|---|---|---|---|---|\n| cake | — | — | delivered | Ordered |\n| wait | — | — | pending | Asked |\n| tell-the-person | — | — | pending | ${note} |\n| tell-the-person-2 | — | — | delivered | Said so |\n\n`
    + section('Can you book the boat…', 'r1', "- What I said I'd do: Book it\n", '`cake`: See to the cake. Step `cake` on `trips/party`: do it there, not here', '`wait`: Wait (also `a/b#c`). Waits for 2027-02-01. Step `wait` on `trips/party`: do it there, not here', '`lunch`: Sort lunch. It was to be step `x` on `trips/party`, so look there first')
    + section('Paint the shed…', 'r2', '') + section('Find a plumber', 'r3', '- How it ended: kept\n', `\`tell-the-person\`: Tell Ada. ${note}`) + section('Find a roofer', 'r4', '- How it ended: kept\n', `\`tell-the-person-2\`: Tell Ada. ${note}`)
    + `## Asked for\n\n${SHED}\n`;
  const { asks } = asksOn({ card: 'trips/half', text });
  assert.deepEqual(asks.slice(1).map((a) => [a.words, a.parts]), [
    ['Can you book the boat…', [{ text: 'See to the cake', done: true }, { text: 'Wait', done: false }, { text: 'Sort lunch', done: false }]],
    ['Find a plumber', [{ text: 'Tell Ada', done: false }]],
  ]);
});

test('a session on a card has the one open ask it keeps, and may have any of several', () => {
  const pond = { card: 'garden/pond' };
  const cards = [card([SHED, entry('mix', ['[x] mix'])]), card([entry('dig'), entry('fill'), entry('a promise', [], 'Birch')], pond), card(entry('hinge'), { card: 'garden/gate' })];
  const { asks } = told(all({ cards }), { working: new Map([...on('garden/shed', null), ...on('garden/pond', 'home')]) });
  assert.deepEqual(asks.map((a) => a.working), ['this', undefined, 'several', 'several', undefined]);
  assert.ok(asks.every((a) => a.parts.every((p) => !p.who)), 'no part is said to be held');
});

test('the last open part of a card is held by the machine of its session, also one that no KVM hears', () => {
  const working = on('garden/shed', 'Cabin.lan', 'cabin', 'HOME');
  const { asks: [ask], machine, others } = told(all(), { working });
  assert.equal(machine, 'home');
  assert.deepEqual(ask.parts[1].who, { now: true, next: null });
  assert.deepEqual(others, [{ id: 'cabin', name: 'Cabin', ago: MIN, parts: [{ ask: ask.id, part: 2, now: true, next: null }] }]);
  assert.equal(parts(all(), { working: on('garden/shed', 'cabin') })[1].who, undefined, 'it is not this one that has it');
  const two = told(all({ cards: [card(entry('two', ['[ ] a', '[ ] b']))] }), { working });
  assert.deepEqual([two.asks[0].working, two.others, two.asks[0].parts.some((p) => p.who)], ['this', [], false], 'which of two it is on, nobody says');
});

test('a part is held by whoever has the issue or pull request that its step is done in, also with other parts left', () => {
  const steps = [['hinge', 'in review', 'https://github.com/example/garden/pull/7 is up. It follows example/old#1'], ['latch', 'pending', 'Ordered in example/old#2. Waits for example/garden#8 to close. Waits for example/garden#9 to be released'], ['oil', 'delivered', 'Waits for example/garden#7 to merge'], ['bell', 'pending', 'See example/garden#7']];
  const table = `\n\n## Steps\n\n| Step | Depends on | Repo | State | Evidence |\n|---|---|---|---|---|\n${steps.map(([id, state, said]) => `| ${id} | — | — | ${state} | ${said} |`).join('\n')}\n`;
  const gate = card(entry('mend the gate', ['[ ] hang it (`hinge`)', '[ ] shut it (`latch`)', '[x] oil it (`oil`)', '[ ] ring it (`bell`)']));
  const cards = [{ ...gate, text: gate.text + table }];
  assert.deepEqual(asksOn(cards[0]).asks[0].parts.map((p) => p.on), [['example/garden#7'], ['example/garden#8'], undefined, undefined]);
  const working = new Map(['7', '8', '9'].flatMap((n) => [...on(`example/garden#${n}`, 'a Dev Box', ...n === '8' ? ['home'] : [])]));
  const { asks: [ask], others } = told(all({ cards }), { working });
  assert.deepEqual(others.map(({ name, parts }) => [name, parts.map((p) => p.part)]), [['a Dev Box', [1, 2]]]);
  assert.match(others[0].id, /^\S+$/, 'a KVM takes no spaces in it');
  assert.deepEqual(ask.parts.map((p) => p.who), [undefined, { now: true, next: null }, undefined, undefined]);
});

test('words cut through an emoji are still text the app can read', () => {
  const long = 'x'.repeat(7999) + '😀';
  const [{ words, parts: [part] }] = told(all({ cards: [card(entry(long, [`[ ] ${long}`]))] })).asks;
  for (const s of [words, part.text]) assert.ok(s.length === 8000 && s.isWellFormed());
});

test('a part has a time only when it was seen to finish, and else the latest it can have been', () => {
  const before = all({ cards: [card(entry('paint the shed', ['[ ] buy paint', '[ ] paint it']))] }), at = Date.parse(CHANGED);
  const look = (ago) => ({ was: asked(before, { now: NOW - ago }).memory });
  assert.deepEqual(parts(all())[0], { text: 'buy paint', done: true, by: at }, 'never looked before');
  assert.deepEqual(parts(all(), look(MIN))[0], { text: 'buy paint', done: true, at });
  assert.deepEqual(parts(all(), look(60 * MIN))[0], { text: 'buy paint', done: true, by: at }, 'asleep in between');
  const seen = asked(all(), { now: NOW, ...look(MIN) }).memory;
  assert.equal(parts(all({ cards: [card(SHED, { updated: '2026-12-29T18:30:00Z' })] }), { was: seen, now: NOW + 31 * MIN })[0].at, at, 'a later change to the card is not a later finish');
});

test('leave that has run out or was answered is not waiting', () => {
  const leave = [{ id: 'l1', expires_at_ms: NOW + MIN, tool_call: { name: 'shell' } }, { id: 'l2', expires_at_ms: NOW - 1 }, { id: 'l3', stage: 'approved', expires_at_ms: NOW + MIN }];
  assert.deepEqual(asked(all({ leave }), { now: NOW }).report.leave, [{ id: 'l1', tool: 'shell', until: NOW + MIN }]);
});

test("it is read from the newest card of the agent's desks and ouro's own database", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-asked-')), bundle = path.join(home, 'AgentBundles', 'ada.ouro'), file = path.join(home, 'seen.json');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const put = (f, text) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
  const keep = (desk, c) => put(path.join(desk, c.card, 'task.md'), c.text);
  const [own, desk] = [path.join(bundle, 'desk'), path.join(home, 'desk')], read = () => askedOf('ada', file, { home, host: 'home', now: NOW });
  put(path.join(bundle, 'agent.json'), JSON.stringify({ desks: { own: '~/desk', away: '~/not here' } }));
  put(path.join(bundle, 'friends', 'o.json'), JSON.stringify(OWNER));
  assert.throws(() => liveCards([own, desk]), 'no desk is not the same as nothing asked');
  keep(own, card(entry('an old copy'), { updated: '2026-12-28T10:00:00Z' }));
  keep(desk, card(SHED, { status: 'collaborating' }));
  keep(own, card(entry('ended here'), { card: 'garden/gate', updated: '2026-12-28T10:00:00Z' }));
  keep(desk, card(entry('ended here'), { card: 'garden/gate', status: 'done' }));
  keep(desk, card(entry('archived'), { card: '_archive/pond' }));
  put(path.join(desk, 'garden', 'track.md'), '');
  await assert.rejects(read(), 'no database is not the same as no approvals');
  fs.mkdirSync(path.join(bundle, 'state'));
  const made = spawnSync('/usr/bin/sqlite3', [path.join(bundle, 'state', 'ouro.db'), `create table approvals (body); insert into approvals values ('{"id":"l1","expires_at_ms":${NOW + MIN}}');`], { encoding: 'utf8' });
  assert.equal(made.stderr, '');
  const { asks, leave } = await read();
  assert.deepEqual(asks.map((a) => [a.words, a.waits]), [['paint the shed', true]]);
  assert.deepEqual(leave, [{ id: 'l1', tool: null, until: NOW + MIN }]);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).looked, NOW);
  // A desk whose Git can't answer: its last answer counts, and without one the list is still told.
  t.mock.method(console, 'error', () => {});
  const sessions = path.join(home, 'seen-sessions.json'), now = async () => (await read()).asks.map((a) => a.working);
  fs.mkdirSync(path.join(desk, '.git'));
  put(sessions, JSON.stringify({ [desk]: { s1: { card: 'garden/shed', at: NOW - MIN } } }));
  assert.deepEqual(await now(), ['this']);
  put(sessions, JSON.stringify({ [desk]: { s1: null } }));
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
