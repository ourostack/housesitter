import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as Health from '../src/keychain-health.mjs';
import { readPromptCauses, promptDelivery } from '../src/prompt-delivery.mjs';
import { tellOfPrompts } from '../src/prompts.mjs';
import { realTell, startTurn } from '../src/recovery.mjs';

const T0 = Date.parse('2026-12-29T00:00:00Z'), STEP = Health.EVERY_MS, MIN = 60000;
const deps = { loginSession: () => 'login', words: async () => null, log: async () => '', ps: async () => '', jobs: async () => new Map() };
function rig(t) {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-pair-')); t.after(() => fs.rmSync(state, { recursive: true, force: true }));
  const log = path.join(state, 'recipient.log'), mode = path.join(state, 'mode');
  const recipient = { protocol: 'housesitter-prompt/1', program: [process.execPath, fileURLToPath(new URL('./recipient.mjs', import.meta.url)), log, mode] };
  const tell = realTell({ state, agent: 'made-up', recipient });
  let n = 0;
  const run = (status, over = {}) => Health.pass({ state, now: T0 + n++ * STEP, check: async () => ({ status, process: '1:x' }), tell, ...over });
  const got = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []).filter((r) => r.kind === 'deliver');
  return { state, tell, recipient, run, got, setMode: (m) => fs.writeFileSync(mode, m) };
}
test('one incident and one recovery reach the recipient, with unknown readings between', async (t) => {
  const r = rig(t);
  for (const s of ['unlocked', 'locked', 'locked', 'unknown', 'locked', 'unlocked', 'unlocked']) await r.run(s);
  const got = r.got(); assert.equal(got.length, 2);
  assert.match(got[0].inbound_key, /:incident$/); assert.equal(got[1].inbound_key, got[0].inbound_key.replace(/incident$/, 'recovery'));
  assert.match(got[0].message, /locked/); assert.match(got[1].message, /recovered/);
  await r.run('locked'); assert.equal(r.got().length, 3); assert.notEqual(r.got()[2].inbound_key, got[0].inbound_key);
});
test('a lost answer, a refusal and a recipient that cannot act keep the notice, and the same key is admitted once', async (t) => {
  const r = rig(t);
  for (const m of ['cannot', 'refuse', 'lost']) { r.setMode(m); await assert.rejects(r.run('locked')); assert.equal(Health.readHealth(r.state).pending.length, 1); }
  r.setMode('ok'); await r.run('locked');
  const got = r.got(); assert.equal(new Set(got.map((g) => g.inbound_key)).size, 1); assert.equal(got.filter((g) => g.fresh).length, 1);
  assert.equal(Health.readHealth(r.state).pending.length, 0);
});
test('a lock that clears before its notice was taken still gives both, in order', async (t) => {
  const r = rig(t); r.setMode('refuse');
  await assert.rejects(r.run('locked')); await assert.rejects(r.run('unlocked'));
  r.setMode('ok'); await r.run('unlocked');
  assert.deepEqual(r.got().filter((g) => g.fresh).map((g) => g.inbound_key.split(':').at(-1)), ['incident', 'recovery']);
});
for (const members of [false, true]) test(`a prompt on the screen during the lock (${members ? 'a member of the cause' : 'no membership, as today'})`, async (t) => {
  const r = rig(t);
  await r.run('locked');
  const causes = readPromptCauses(r.state);
  if (members) causes[0].windows = [{ owner: 'SecurityAgent', id: 7 }];
  await tellOfPrompts([{ key: 'SecurityAgent 7', owner: 'SecurityAgent', at: new Date(T0).toISOString() }], r.tell, { state: r.state, name: 'Made-up Mac', causes, deps, now: T0 + 6 * MIN });
  const keys = new Set(r.got().map((g) => g.inbound_key));
  console.log(`RESULT membership=${members} turns=${keys.size}`);
  assert.equal(keys.size, members ? 1 : 2);
});
// ---- which prompts belong to one incident, and whether the queue drains (asserted) ----
const box = (id, owner = 'SecurityAgent') => ({ key: `${owner} ${id}`, owner, at: new Date(T0).toISOString() });
const naming = (rows, ...ids) => rows.map((c) => ({ ...c, windows: ids.map((id) => ({ owner: 'SecurityAgent', id })) }));
const show = (r, up, causes, minute = 6, tell = r.tell) => tellOfPrompts(up, tell, { state: r.state, name: 'Made-up Mac', causes, deps, now: T0 + minute * MIN });
const freshKeys = (r) => r.got().filter((g) => g.fresh).map((g) => g.inbound_key);
const phase = (k) => (/:(incident|recovery)$/.exec(k) || [, 'own'])[1];

test('membership: the detector names no window today, so every prompt is its own notice', async (t) => {
  const r = rig(t); await r.run('locked');
  const causes = readPromptCauses(r.state);
  assert.deepEqual(causes.map((c) => c.windows), [[]]);
  await show(r, [box(7), box(8)], causes);
  assert.deepEqual(freshKeys(r).map(phase), ['incident', 'own', 'own']);
});
test('membership: named windows share the incident; an unnamed keychain box and a permission box do not', async (t) => {
  const r = rig(t); await r.run('locked');
  await show(r, [box(7), box(8), box(9), box(10, 'universalAccessAuthWarn')], naming(readPromptCauses(r.state), 7, 8));
  assert.deepEqual(freshKeys(r).map(phase), ['incident', 'own', 'own']);
});
test('membership: the same window number under another owner does not match', async (t) => {
  const r = rig(t); await r.run('locked');
  await show(r, [box(7, 'universalAccessAuthWarn')], naming(readPromptCauses(r.state), 7));
  assert.deepEqual(freshKeys(r).map(phase), ['incident', 'own']);
});
test('membership: an unreadable status keeps it, a recovered incident does not claim a box', async (t) => {
  const r = rig(t); await r.run('locked'); await r.run('unknown');
  assert.equal(readPromptCauses(r.state)[0].status, 'unknown');
  await show(r, [box(7)], naming(readPromptCauses(r.state), 7));
  assert.deepEqual(freshKeys(r).map(phase), ['incident']);
  await r.run('unlocked');
  await show(r, [box(7), box(8)], naming(readPromptCauses(r.state), 7, 8), 20);
  assert.ok(freshKeys(r).filter((k) => phase(k) === 'own').length >= 1);
});
test('membership: a new box that reuses a closed member\'s number is not a member', async (t) => {
  const r = rig(t); await r.run('locked');
  await show(r, [box(7)], naming(readPromptCauses(r.state), 7));
  await show(r, [], readPromptCauses(r.state), 7);
  await show(r, [{ ...box(7), at: new Date(T0 + 8 * MIN).toISOString() }], readPromptCauses(r.state), 14);
  assert.deepEqual(freshKeys(r).map(phase), ['incident', 'own']);
});
test('membership: LIMIT a box told of before the incident names it gives two turns', async (t) => {
  const r = rig(t);
  await show(r, [box(7)], []);
  await r.run('locked');
  await show(r, [box(7)], naming(readPromptCauses(r.state), 7), 12);
  console.log(`RESULT late membership turns=${freshKeys(r).length} ${freshKeys(r).map(phase)}`);
  assert.deepEqual(freshKeys(r).map(phase), ['own', 'incident']);
});

for (const why of ['the incident recovered first', 'the prompt went as information first', 'the recipient changed']) for (const said of [false, true]) test(`queue: ${why}, ${said ? 'the refusal says settled: drains' : 'the refusal says nothing: stuck (control)'}`, async (t) => {
  const r = rig(t), told = [];
  let base = r.tell;
  const tell = async (text, o) => { const x = await base(text, o); if (!said) { delete x.settled; delete x.heldAlone; } return x; };
  const run = (status) => r.run(status, { tell });
  r.setMode('refuse');
  if (why === 'the prompt went as information first') r.setMode('cannot'); // so nothing is committed to a route
  await assert.rejects(run('locked'));
  const first = Health.readHealth(r.state).episode.id;
  if (why === 'the incident recovered first') {
    await show(r, [box(7)], naming(readPromptCauses(r.state), 7));
    await assert.rejects(run('unlocked'));
    promptDelivery({ state: r.state, causes: readPromptCauses(r.state), loginSession: 'login', now: T0 + 12 * MIN }).groups([]);
  } else if (why === 'the prompt went as information first') {
    const missing = async (text, o) => (o.actionable ? { ok: false, blocked: true, missingRecipient: true } : (told.push(o.inboundKey), { ok: true }));
    await show(r, [box(7)], naming(readPromptCauses(r.state), 7), 6, missing);
    assert.deepEqual(told, [`${first}:incident`]);
  } else {
    base = realTell({ state: r.state, agent: 'made-up', recipient: { ...r.recipient, program: [...r.recipient.program, 'another'] } });
  }
  r.setMode('ok');
  const go = async (status) => { try { await run(status); return null; } catch (e) { return e.message; } };
  const errors = [await go('unlocked'), await go('locked'), await go('unlocked')];
  const pending = Health.readHealth(r.state).pending.map((p) => p.phase), keys = freshKeys(r), second = keys.find((k) => phase(k) === 'incident');
  console.log(`RESULT ${why} settled=${said} pending=${pending.length} admitted=${keys.map(phase)} error=${errors[2]?.slice(0, 90)}`);
  assert.equal(new Set(keys).size, keys.length, 'no key admitted twice');
  assert.ok(!keys.includes(`${first}:incident`), 'the settled key never reaches the recipient');
  if (said) {
    assert.deepEqual(errors, [null, null, null]); assert.deepEqual(pending, []);
    assert.deepEqual(keys.map(phase), ['recovery', 'incident', 'recovery']);
    assert.equal(keys[0], `${first}:recovery`); assert.notEqual(second, `${first}:incident`);
  } else { assert.ok(errors.every((e) => /no second notice was sent/.test(e))); assert.equal(pending.length, 4); assert.deepEqual(keys, []); }
});
for (const mode of ['refuse', 'cannot', 'lost']) test(`queue: a passing failure (${mode}) is never called settled and keeps its place`, async (t) => {
  const r = rig(t), results = []; r.setMode(mode);
  const tell = async (text, o) => { const x = await r.tell(text, o); results.push(x); return x; };
  await assert.rejects(r.run('locked', { tell }));
  assert.equal('settled' in results[0], false); assert.equal(Health.readHealth(r.state).pending.length, 1);
  r.setMode('ok'); await r.run('locked', { tell });
  assert.deepEqual(freshKeys(r).length + (mode === 'lost' ? 0 : 0), 1); assert.equal(Health.readHealth(r.state).pending.length, 0);
});
test('queue: a changed prompt observation is not called settled', async (t) => {
  const r = rig(t);
  const x = await r.tell('made up', { actionable: true, inboundKey: 'made-up-key', promptGuard: () => () => false });
  assert.equal(x.ok, false); assert.equal('settled' in x, false); assert.equal('heldAlone' in x, false); assert.equal(r.got().length, 0);
});
test('queue: a lock notice held for an absent recipient is kept while the lock lasts, and goes when that recipient is back', async (t) => {
  const r = rig(t); r.setMode('refuse');
  await assert.rejects(r.run('locked')); r.setMode('ok');
  const other = realTell({ state: r.state, agent: 'made-up', recipient: { ...r.recipient, program: [...r.recipient.program, 'another'] } });
  await assert.rejects(r.run('locked', { tell: other }), /no second notice was sent/);
  assert.deepEqual(Health.readHealth(r.state).pending.map((p) => p.phase), ['incident']); assert.deepEqual(freshKeys(r), []);
  await r.run('locked');
  assert.deepEqual(freshKeys(r).map(phase), ['incident']); assert.deepEqual(Health.readHealth(r.state).pending, []);
  console.log('RESULT recipient back: the kept notice went once');
});

// ---- tried is not told: what became of the information notice decides whether the incident may still go ----
const ends = { sent: () => ({ ok: true }), 'never sent': () => ({ ok: false, notSent: true }), failed: () => ({ ok: false }), 'timed out': () => ({ ok: false, timedOut: true }), unconfirmed: () => ({ ok: false, uncertain: true }), 'cut off': () => { throw new Error('made-up crash'); } };
for (const [how, end] of Object.entries(ends)) for (const closed of [true, false]) test(`told: information ${how}, prompt ${closed ? 'closed' : 'still open'} before the recipient is set up`, async (t) => {
  const r = rig(t), heard = [];
  let informed = 0;
  const none = async (text, o) => { if (o.actionable) return { ok: false, blocked: true, missingRecipient: true }; informed++; const x = end(); if (x.ok) heard.push('information'); return x; };
  r.setMode('cannot'); await assert.rejects(r.run('locked'));
  const id = Health.readHealth(r.state).episode.id, named = () => naming(readPromptCauses(r.state), 7);
  await show(r, [box(7)], named(), 6, none).catch(() => {});
  assert.equal(informed, 1);
  if (closed) await show(r, [], named(), 8);
  const episode = () => JSON.parse(fs.readFileSync(path.join(r.state, 'prompt-delivery.json'), 'utf8')).episodes[0];
  assert.equal(episode().inboundKey, `${id}:incident`);
  assert.equal(episode().status, 'pending', 'a closed prompt does not end the incident that named it');
  r.setMode('ok');
  const error = await r.run('locked').then(() => null, (e) => e.message);
  const pending = () => Health.readHealth(r.state).pending.map((p) => p.phase);
  const first = { pending: pending(), heard: [...heard, ...freshKeys(r).map(phase)] };
  if (!closed) await show(r, [box(7)], named(), 90, async (text, o) => { if (!o.informational) return r.tell(text, o); heard.push('information again'); return { ok: false, notSent: true }; }).catch(() => {});
  const before = [...heard, ...freshKeys(r).map(phase)];
  const later = [];
  for (const s of ['unlocked', 'locked', 'unlocked']) later.push(await r.run(s).then(() => null, (e) => e.message));
  console.log(`RESULT told how="${how}" closed=${closed} first=${JSON.stringify(first)} beforeRecovery=${before} end=${freshKeys(r).map(phase)} pending=${pending().length}`);
  if (how === 'sent') { assert.deepEqual(first, { pending: [], heard: ['information'] }); assert.equal(error, null); }
  else if (how === 'never sent') { assert.deepEqual(first, { pending: [], heard: ['incident'] }); assert.equal(error, null); }
  else { assert.deepEqual(first, { pending: ['incident'], heard: [] }); assert.match(error, /not accepted/); }
  assert.ok(before.length <= 1, `one notice at most before recovery: ${before}`);
  assert.deepEqual(later, [null, null, null]); assert.deepEqual(pending(), []);
  assert.deepEqual(freshKeys(r).map(phase).slice(how === 'never sent' ? 1 : 0), ['recovery', 'incident', 'recovery']);
});

// The same through the real sender, with made-up programs: only a turn that never started leaves the incident free to go.
for (const [how, home, turn, has] of [
  ['no agent program on the Mac', 'empty', null, () => false],
  ['the program could not be started', 'v2', async () => ({ code: 1, stderr: 'made-up', notSent: true }), () => false],
  ['the program is really missing', 'v2', (o) => startTurn({ ...o, program: [path.join(o.state, 'missing')] }), () => false],
  ['the program ended with an error', 'v2', async () => ({ code: 1, stderr: 'made-up' }), () => false],
  ['the receipt could not be read', 'v2', async () => ({ code: 0 }), () => { throw new Error('made-up'); }],
  ['the program could not be started, but the receipt could not be read either', 'v2', async () => ({ code: 1, stderr: 'made-up', notSent: true }), () => { throw new Error('made-up'); }],
]) test(`told by the real sender: ${how}`, async (t) => {
  const r = rig(t), dir = path.join(r.state, 'home'), bin = path.join(dir, '.local', 'bin', 'ouro-v2');
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  if (home === 'v2') { fs.writeFileSync(bin, '#!/bin/sh\nexit 1\n', { mode: 0o755 }); fs.mkdirSync(path.join(dir, 'AgentBundles', 'made-up.ouro', 'state'), { recursive: true }); fs.writeFileSync(path.join(dir, 'AgentBundles', 'made-up.ouro', 'state', 'ouro.db'), ''); }
  let tried = 0;
  const real = realTell({ state: r.state, home: dir, agent: 'made-up', recipient: null, has, turn: (o) => { tried++; return turn(o); } });
  r.setMode('cannot'); await assert.rejects(r.run('locked'));
  const none = (text, o) => (o.actionable ? { ok: false, blocked: true, missingRecipient: true } : real(text, o));
  await show(r, [box(7)], naming(readPromptCauses(r.state), 7), 6, none);
  assert.equal(tried, home === 'v2' ? 1 : 0);
  const free = how.startsWith('no agent') || ['the program could not be started', 'the program is really missing'].includes(how);
  r.setMode('ok');
  if (free) await r.run('locked'); else await assert.rejects(r.run('locked'), /not accepted/);
  assert.deepEqual(freshKeys(r).map(phase), free ? ['incident'] : []);
  await r.run('unlocked');
  assert.deepEqual(freshKeys(r).map(phase), free ? ['incident', 'recovery'] : ['recovery']);
  assert.deepEqual(Health.readHealth(r.state).pending, []);
});
for (const m of ['refuse', 'lost']) test(`after a notice that was never sent, a recipient that answers "${m}" first is still told once`, async (t) => {
  const r = rig(t); r.setMode('cannot'); await assert.rejects(r.run('locked'));
  const named = naming(readPromptCauses(r.state), 7);
  await show(r, [box(7)], named, 6, async (_, o) => (o.actionable ? { ok: false, blocked: true, missingRecipient: true } : { ok: false, notSent: true }));
  r.setMode(m); await assert.rejects(r.run('locked'));
  r.setMode('ok'); await r.run('locked'); await show(r, [box(7)], named, 90);
  assert.deepEqual(freshKeys(r).map(phase), ['incident']);
});
test('an ordinary prompt whose information was never sent keeps to that route', async (t) => {
  const r = rig(t), keys = [];
  await show(r, [box(7)], [], 6, async (_, o) => { if (o.actionable) { keys.push(o.inboundKey); return { ok: false, blocked: true, missingRecipient: true }; } return { ok: false, notSent: true }; });
  assert.equal(promptDelivery({ state: r.state, causes: [] }).commitRoute(keys[0], 'a'.repeat(64)), false);
});
