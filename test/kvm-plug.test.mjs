// The plug on the KVM's own cord (src/kvm-plug.mjs): when a Mac may cut the KVM's power, with fakes.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import * as K from '../src/kvm-plug.mjs';
import { fingerprint, pinnedAgent } from '../src/kvmd.mjs';

const MIN = 60000;
const HOUR = 60;
const T0 = Date.UTC(2026, 11, 22, 9, 0);
const up = { plug: { on: true, watts: 4 }, ssh: true, https: true, sitter: 'sees', heard: null };
const dead = { ...up, ssh: false, https: false, sitter: null, heard: 7 }; // the outbox still shows its last report
const blind = { ...up, sitter: 'blind' };
const unsure = { ...up, sitter: null };
const noPlug = { error: 'timeout' };

// Looks every `every` minutes; `at(i, sinceCut)` is what minute i looks like (null: this Mac was asleep).
async function run(minutes, at, { state = {}, every = 1, revive = async () => 'ok', cut = async () => {}, tell, clock = (i) => T0 + i * MIN } = {}) {
  let s = state; const acts = []; const told = []; let cuts = 0; let why = ''; let last = null;
  for (let i = 0; i <= minutes; i += every) {
    const seen = at(i, last == null ? null : i - last);
    if (!seen) continue;
    const r = await K.pass({ name: 'mini', look: async () => seen, cut: async () => { cuts++; last = i; await cut(); }, on: async () => {}, revive, tell: tell || (async (t, b) => { told.push(`${t}. ${b}`); return true; }), load: () => s, save: (x) => { s = structuredClone(x); }, beatMin: 10, now: () => clock(i) });
    if (r.act) acts.push([i, r.act]);
    why = r.why;
  }
  return { acts, told, cuts, state: s, why };
}

test('kvm plug: a dead KVM is cut after 15 minutes, once, and left alone when it is back', async () => {
  const r = await run(3 * HOUR, (i, since) => (i < 3 ? up : since == null || since < 2 ? dead : since < 4 ? unsure : up));
  assert.deepEqual(r.acts, [[18, 'cut']]);
  assert.equal(r.told.length, 1);
  assert.match(r.told[0], /cut its power for 10 s\. mini itself/);
});

test('kvm plug: a short silence, or SSH still alive, never cuts', async () => {
  assert.deepEqual((await run(HOUR, (i) => (i % 14 === 13 ? up : dead))).acts, []);
  assert.equal((await run(4 * HOUR, () => ({ ...dead, ssh: true }))).cuts, 0);
});

test('kvm plug: never more than two cuts a day, however the KVM fails in between', async () => {
  const day = 23 * HOUR;
  const always = await run(day, () => dead);
  const boots = await run(day, (i, since) => (since != null && since >= 1 && since < 4 ? up : dead)); // boots, runs 3 minutes, dies
  const stillBlind = await run(day, (i, since) => (since != null && since < 3 ? unsure : blind)); // SSH is back before the sitter looks
  for (const [what, r] of Object.entries({ always, boots, stillBlind })) {
    assert.equal(r.cuts, 2, what);
    assert.equal(r.acts.filter((a) => a[1] === 'tell').length, 1, `${what}: says once that it needs a person`);
  }
  assert.deepEqual(always.acts, [[15, 'cut'], [31, 'cut'], [47, 'tell']]);
  const unsent = await run(49, () => dead, { tell: async () => false });
  assert.deepEqual(unsent.acts.slice(2).map((x) => x[1]), ['tell', 'tell', 'tell'], 'a message that did not get out is tried again');
});

test('kvm plug: when the plug is silent too it may be this network, so it never cuts, and says so once after an hour', async () => {
  const r = await run(5 * HOUR, () => ({ ...dead, plug: noPlug }));
  assert.deepEqual(r.acts, [[60, 'tell']]);
  assert.match(r.told[0], /may be this network/);
});

test('kvm plug: after an outage of this network the plug and the KVM come back together, and nothing is cut', async () => {
  assert.equal((await run(3 * HOUR, (i) => (i < 40 ? { ...dead, plug: noPlug } : i < 43 ? dead : up))).cuts, 0);
});

test('kvm plug: a missed plug or a look that cannot tell delays a cut, and never prevents it', async () => {
  assert.equal((await run(HOUR, (i) => (i % 10 === 9 ? { ...dead, plug: noPlug } : dead))).acts[0][0], 15);
  const r = await run(HOUR, (i) => (i % 8 === 7 ? unsure : blind));
  assert.deepEqual(r.acts.slice(0, 2), [[5, 'revive'], [20, 'cut']]);
  assert.equal((await run(HOUR, () => dead, { every: 5 })).acts[0][1], 'cut', 'looks 5 minutes apart, on a loaded Mac');
});

test('kvm plug: a sitter still reporting through the outbox keeps its power, whatever its clock says', async () => {
  for (const skew of [0, -20 * MIN, 24 * HOUR * MIN]) assert.equal((await run(6 * HOUR, (i) => ({ ...dead, heard: T0 + skew + Math.floor(i / 10) * 10 * MIN }))).cuts, 0, `skew ${skew / MIN} min`);
  assert.deepEqual((await run(15, () => ({ ...dead, heard: T0 + 24 * HOUR * MIN }))).acts, [[15, 'cut']], 'a stamp from the future that never changes is no sign of life');
  const slow = K.judge(dead, { silent: { since: T0, looks: 19, heard: 7, heard_since: T0 }, last_look_at: T0 + 19 * MIN }, T0 + 20 * MIN, { beatMin: 30 });
  assert.equal(slow.act, null, 'a sitter that reports every 30 min gets 35');
});

test('kvm plug: with no outbox, or one it cannot read, the KVM gets an hour', async () => {
  assert.deepEqual((await run(61, () => ({ ...dead, heard: null }))).acts, [[60, 'cut']]);
  assert.deepEqual((await run(61, () => ({ ...dead, heard: null, outbox_error: 'HTTP 502' }))).acts, [[60, 'cut']]);
  assert.deepEqual((await run(17, (i) => (i === 15 ? { ...dead, heard: null, outbox_error: 'HTTP 502' } : dead))).acts, [[16, 'cut']]);
});

test('kvm plug: this Mac asleep, or its clock set back, is not the KVM silent', async () => {
  assert.deepEqual((await run(29, (i) => (i > 4 && i < 16 ? null : dead))).acts, []);
  const back = await run(HOUR, () => dead, { clock: (i) => T0 + i * MIN - (i >= 10 ? 24 * HOUR * MIN : 0) });
  assert.deepEqual(back.acts[0], [25, 'cut'], 'the count starts again at the new time');
});

test('kvm plug: blind gets its video restarted first, and is cut only if that did not help', async () => {
  assert.deepEqual((await run(30, (i) => (i < 6 ? blind : up))).acts, [[5, 'revive']]);
  assert.deepEqual((await run(21, () => blind)).acts, [[5, 'revive'], [20, 'cut']]);
  assert.deepEqual((await run(21, () => blind, { revive: async () => { throw new Error('budget used'); } })).acts, [[5, 'revive'], [20, 'cut']]);
});

test('kvm plug: a plug that is off is turned on, which is no cut, and said once', async () => {
  const r = await run(10, () => ({ ...dead, plug: { on: false, watts: 0 } }));
  assert.ok(r.acts.every((a) => a[1] === 'turn-on'));
  assert.deepEqual([r.cuts, r.told.length, r.state.cuts.length], [0, 1, 0]);
});

test('kvm plug: a cut is written down before it is made, and one the plug did not confirm still counts', async () => {
  let s = { silent: { since: T0 - 16 * MIN, looks: 15, heard: 7, heard_since: T0 - 16 * MIN }, last_look_at: T0 - MIN };
  let atCut = null; let said = '';
  await K.pass({ name: 'mini', look: async () => dead, cut: async () => { atCut = structuredClone(s); throw new Error('timeout'); }, tell: async (t, b) => { said = b; return true; }, load: () => s, save: (x) => { s = structuredClone(x); }, now: () => T0 });
  assert.deepEqual([atCut.cuts, s.cuts], [[T0], [T0]]);
  assert.match(said, /tried to cut its power, but the plug did not confirm it: timeout/);
});

test('kvm plug: a missing, broken or empty state file starts afresh', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hs-kvm-plug-')), 'state.json');
  for (const text of [undefined, '{', 'null']) { if (text != null) fs.writeFileSync(file, text); assert.deepEqual(K.loadState(file), {}); }
});

test('kvm plug: blind means a signal it cannot read, not a screen it does not know', () => {
  assert.equal(K.isBlind({ obs: { video: true, ocr_error: 'HTTP 500', frame_error: 'no keyframe', screen: 'unknown' } }), true);
  assert.equal(K.isBlind({ obs: { video: true, eyes: 'frame', ocr_note: 'HTTP 500', screen: 'unknown' } }), false);
  assert.equal(K.isBlind({ obs: { video: true, screen: 'unknown' } }), false);
  assert.equal(K.isBlind({ obs: { video: false, screen: 'blank' } }), false);
});

test('kvm plug: a KVM that refuses this key is alive; SSH, which blocks, is asked alone', async () => {
  const order = [];
  const see = (r) => K.look({ ssh: async () => { order.push('ssh'); await null; order.push('ssh done'); return r; }, plug: async () => { order.push('plug'); return { on: true }; }, https: async () => false, sitter: async () => null, outboxAt: async () => 7 });
  assert.equal((await see({ status: 255, stderr: 'root@kvm: Permission denied (publickey).' })).ssh, true);
  assert.deepEqual(order, ['ssh', 'ssh done', 'plug']);
  const gone = await see({ status: 255, stderr: 'ssh: connect to host 10.0.0.2 port 22: Operation timed out' });
  assert.deepEqual([gone.ssh, gone.https, gone.heard], [false, false, 7]);
  assert.equal((await see({ status: null, stderr: '' })).ssh, false, 'ssh that hung is dead');
});

test('kvm plug: a KVM that takes the connection and never answers is dead, in bounded time', async () => {
  const held = [];
  const server = net.createServer((c) => { held.push(c); c.on('error', () => {}); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  try {
    assert.equal(await K.httpsAnswers(`https://127.0.0.1:${port}`, { ms: 200 }), false);
    const agent = pinnedAgent({ host: '127.0.0.1', port, pin: 'x', handshakeMs: 200 });
    await assert.rejects(new Promise((res, rej) => { agent.createConnection({ host: '127.0.0.1', port }, (e, s) => (e ? rej(e) : res(s))); }), /no TLS answer/);
  } finally { held.forEach((c) => c.destroy()); server.close(); }
});

test("kvm plug: never the Mac's own plug, known by its MAC or its address", () => {
  const plug = { mac: 'AABBCC001122', ip: '10.0.0.9' };
  assert.equal(K.plugTaken(plug, null, undefined), null);
  assert.equal(K.plugTaken(plug, { url: 'http://10.0.0.8', mac: 'ff:ff:ff:ff:ff:ff' }), null);
  assert.match(K.plugTaken(plug, { url: 'http://10.0.0.8', mac: 'aa:bb:cc:00:11:22' }), /the Mac's own/);
  assert.match(K.plugTaken(plug, { url: 'http://10.0.0.9' }), /the Mac's own/);
  assert.match(K.plugTaken(plug, null, { url: 'http://10.0.0.9' }), /the Mac's own/);
  assert.match(K.plugTaken(plug, undefined), /can't be asked/);
});

test('kvm plug: the plug turns itself back on', async () => {
  const calls = [];
  await K.cut('10.0.0.9', 'pw', { call: async (...a) => { calls.push(a); } });
  assert.deepEqual(calls, [['10.0.0.9', 'Switch.Set', { id: 0, on: false, toggle_after: 10 }, { password: 'pw' }]]);
});

test('kvm plug: the attended proof needs a new boot and then a new look, whatever the KVM clock says', async () => {
  const go = (id, at) => { let t = T0; let off = null; const s = () => (off == null ? -1 : (t - off) / 1000); return K.prove({ bootId: async () => id(s()), sitterAt: async () => at(s()), cut: async () => { off = t; }, sleep: async (ms) => { t += ms; }, now: () => t }); };
  const boot = (s) => (s < 0 ? 'a' : s < 60 ? null : 'b');
  const ok = await go(boot, (s) => (s < 90 ? 500 : 3)); // the old look is still on disk; the new one says 1970
  assert.deepEqual([ok.ok, ok.boot_s, ok.sitter_s], [true, 60, 90]);
  assert.match((await go(() => 'a', () => 1)).why, /isn't on this plug/);
  assert.match((await go((s) => (s < 0 ? 'a' : null), () => 1)).why, /did not answer within 5 min/);
  assert.match((await go(boot, () => 500)).why, /sitter has not looked/);
});

test('kvm plug: a half-dead KVM is not left alone: SSH dead while its web page answers', async () => {
  const web = { ...dead, https: true };
  assert.deepEqual((await run(61, () => web)).acts, [[60, 'cut']], 'its sitter has reported nothing for an hour');
  assert.equal((await run(6 * HOUR, (i) => ({ ...web, heard: Math.floor(i / 10) }))).cuts, 0, 'a sitter that still reports keeps its power');
  const noOutbox = await run(5 * HOUR, () => ({ ...web, heard: null }));
  assert.deepEqual([noOutbox.cuts, noOutbox.told.length], [0, 1], 'no way to know, so it asks for a look');
  assert.deepEqual((await run(61, (i) => (i % 10 === 9 ? web : dead))).acts, [[60, 'cut']], 'the web page answers now and then');
});

test('kvm plug: one kind of trouble never wipes the evidence of another', async () => {
  const r = await run(HOUR, (i) => (i % 10 === 9 ? dead : blind));
  assert.deepEqual(r.acts.slice(0, 2), [[5, 'revive'], [20, 'cut']]);
});

test('kvm plug: SSH works but the sitter says nothing for an hour: one message, no cut', async () => {
  const r = await run(5 * HOUR, () => unsure);
  assert.deepEqual([r.acts, r.cuts], [[[60, 'tell']], 0]);
  assert.match(r.told[0], /SSH to it works, so start there/);
});

test('kvm plug: a plug that misses a look now and then is not called unusable', async () => {
  const r = await run(5 * HOUR, (i) => ({ ...blind, plug: i % 10 === 9 ? noPlug : up.plug }));
  assert.ok(!r.told.some((x) => /plug can't be used/.test(x)));
});

test('kvmd: a process blocked past the handshake deadline still hears a healthy KVM', async () => {
  let secure; const sock = { once: (e, f) => { if (e === 'secureConnect') secure = f; }, off() {}, destroy() {}, getPeerCertificate: () => ({ raw: Buffer.from('cert') }) };
  const agent = pinnedAgent({ host: 'blocked.test', pin: fingerprint(Buffer.from('cert')), handshakeMs: 100, connect: () => sock });
  const got = new Promise((res, rej) => { agent.createConnection({}, (e, s) => (e ? rej(e) : res(s))); });
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1300); // as a synchronous ssh does
  setTimeout(() => secure(), 20);
  assert.equal(await got, sock);
});
