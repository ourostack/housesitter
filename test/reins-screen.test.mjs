// The screen `ls` returns follows the Reins protocol's section 1: focus, path, state, context and the actions accepted now,
// each {name, title, input?, from}. Checked on a healthy KVM and on a sitter that can type the password.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as R from '../src/reins.mjs';

const kvm = { video: { online: true }, hid: { keyboard_online: true } };

test('ls: the screen has the protocol fields, and each action names its title and the node that offers it', () => {
  const scr = R.screen('studio', { kvm, sitter: { state: 'filevault', at: Date.now(), can: { unlock: true } } });
  assert.equal(scr.focus, 'studio');
  assert.deepEqual(scr.path, ['studio']);
  assert.deepEqual(scr.context, {});
  assert.ok(scr.state && 'kvm' in scr.state && 'sitter' in scr.state);
  assert.ok(scr.actions.length > 0);
  for (const a of scr.actions) {
    assert.equal(typeof a.name, 'string');
    assert.equal(typeof a.title, 'string');
    assert.equal(a.from, 'studio');
  }
  assert.equal(scr.actions.find((a) => a.name === 'want_desktop') === undefined, true, 'offered only when the lock policy allows it');
});

test('ls: an action that takes no input has no input schema, and do refuses input it does not take', async () => {
  const scr = R.screen('studio', { kvm, sitter: { state: 'filevault', at: Date.now(), can: { unlock: true } } });
  const unlock = scr.actions.find((a) => a.name === 'unlock');
  assert.equal(unlock.title, 'Unlock');
  assert.equal('input' in unlock, false);
  const sitter = { op: async () => ({ ok: true, result: 'typed' }) };
  await assert.rejects(R.run('studio', 'unlock', { surprise: 1 }, { scr, hands: null, sitter }), (e) => e.code === 'input-invalid');
});

test('ls: a sitter record that has gone late is marked not fresh, and offers no action that needs the sitter', () => {
  const now = 1_000_000_000;
  const rec = { state: 'healthy', can: { unlock: true, plug: true }, lock_policy: true, obs: { screen: 'lock' }, interval_sec: 60 };
  const fresh = R.screen('studio', { kvm: null, sitter: { ...rec, at: now - 60_000 }, now });
  assert.equal(fresh.state.sitter.fresh, true);
  assert.ok(fresh.actions.some((a) => a.name === 'power_cycle'));
  const late = R.screen('studio', { kvm: null, sitter: { ...rec, at: now - 9 * 60_000 }, now });
  assert.equal(late.state.sitter.fresh, false);
  assert.equal(late.state.sitter.age_sec, 540);
  for (const n of ['unlock', 'want_desktop', 'power_cycle', 'power_on']) assert.equal(late.actions.some((a) => a.name === n), false, n);
});

test('ls: a missing or invalid time is unknown, never current, and an absent live KVM offers no picture or input', () => {
  const now = 1_000_000_000;
  const rec = { state: 'filevault', can: { unlock: true, plug: true }, lock_policy: true, obs: { screen: 'login' } };
  const sitterOnly = ['unlock', 'want_desktop', 'power_cycle', 'power_on'];
  for (const at of [undefined, null, 'soon', NaN, 0, -5]) {
    const scr = R.screen('studio', { kvm, sitter: { ...rec, at }, now });
    assert.equal(scr.state.sitter.fresh, null, String(at));
    assert.equal(scr.state.sitter.age_sec, null, String(at));
    for (const n of sitterOnly) assert.equal(scr.actions.some((a) => a.name === n), false, `${n} with at=${at}`);
  }
  const noKvm = R.screen('studio', { kvm: null, sitter: { ...rec, at: now - 1000, can: { unlock: false } }, now });
  assert.equal(noKvm.state.sitter.fresh, true);
  assert.deepEqual(noKvm.actions.map((a) => a.name), ['want_desktop']);
});

test('ls: an outbox copy that came on time is delivered on time but never a current look; direct, truly late and missing differ', () => {
  const now = 1_000_000_000;
  const rec = (ago) => ({ state: 'filevault', can: { unlock: true }, interval_sec: 60, at: now - ago * 1000 });
  const names = (s) => s.actions.map((a) => a.name);
  const nineOutbox = R.screen('studio', { kvm: null, sitter: rec(540), via: { sitter: 'outbox (GitHub)' }, now });
  assert.deepEqual([nineOutbox.state.sitter.fresh, nineOutbox.state.sitter.delivery, nineOutbox.state.sitter.age_sec], [false, 'outbox-on-time', 540]);
  assert.equal(names(nineOutbox).includes('unlock'), false, 'a longer publication interval never authorizes an old look');
  const nineDirect = R.screen('studio', { kvm: null, sitter: rec(540), via: { sitter: 'ssh kvm' }, now });
  assert.deepEqual([nineDirect.state.sitter.fresh, nineDirect.state.sitter.delivery], [false, 'direct']);
  const lateOutbox = R.screen('studio', { kvm: null, sitter: rec(13 * 60), via: { sitter: 'outbox (GitHub)' }, now });
  assert.deepEqual([lateOutbox.state.sitter.fresh, lateOutbox.state.sitter.delivery], [false, 'outbox-late']);
  const lateCustom = R.screen('studio', { kvm: null, sitter: rec(13 * 60), via: { sitter: 'outbox (GitHub)' }, now, beatMin: 15 });
  assert.equal(lateCustom.state.sitter.delivery, 'outbox-on-time');
  const missing = R.screen('studio', { kvm: null, sitter: { state: 'healthy' }, via: { sitter: 'outbox (GitHub)' }, now });
  assert.deepEqual([missing.state.sitter.fresh, missing.state.sitter.delivery], [null, null]);
  const current = R.screen('studio', { kvm: null, sitter: rec(30), via: { sitter: 'outbox (GitHub)' }, now });
  assert.equal(names(current).includes('unlock'), true);
});
