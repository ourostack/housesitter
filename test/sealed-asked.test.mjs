import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDecipheriv } from 'node:crypto';
import { publishAsked, sealAsked } from '../src/sealed-asked.mjs';

const key = Buffer.alloc(32, 7), machine = 'synthetic-devbox', at = Date.parse('2026-12-30T00:00:00Z');
const record = { id: machine, agent: 'Birch', mac: 'Devbox', quiet: false, asks: [{ id: 'shed', words: 'Paint the shed', parts: [{ text: 'Paint the door', done: false, who: { now: true, next: null } }] }], leave: [] };
const approval = { enabled: true, fields: ['asks'], askIds: ['shed'] };
function open(envelope, secret = key, as = envelope.machine) {
  const bytes = Buffer.from(envelope.sealed, 'base64'), decipher = createDecipheriv('aes-256-gcm', secret, bytes.subarray(0, 12));
  decipher.setAAD(Buffer.from(`housesitter/asked/${envelope.version}/${as}`));
  decipher.setAuthTag(bytes.subarray(-16));
  return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]));
}

test('an unapproved work machine reads nothing and sends nothing', async () => {
  for (const value of [undefined, {}, { enabled: false }]) {
    let reads = 0, sends = 0;
    const result = await publishAsked({ policy: () => value, read: () => { reads++; }, send: () => { sends++; } });
    assert.equal(result.sent, false);
    assert.deepEqual([reads, sends], [0, 0]);
  }
});

test('only individually approved asks leave, encrypted through the intermediary', async () => {
  let sent;
  await publishAsked({ policy: () => approval, read: () => ({ ...record, asks: [...record.asks, { id: 'private', words: 'Not approved' }], leave: [{ id: 'secret-approval' }] }), send: (value) => { sent = value; }, key, machine, sequence: 1, now: () => at });
  assert.deepEqual(Object.keys(sent), ['version', 'machine', 'sealed']);
  assert.equal(JSON.stringify(sent).includes('Paint'), false);
  assert.equal(JSON.stringify(sent).includes('Birch'), false);
  assert.deepEqual(open(sent), { sequence: 1, at, report: record });
});

test('the non-owner and intermediary cannot open or change the assigned part', () => {
  const envelope = sealAsked({ machine, sequence: 1, at, report: record }, key);
  assert.throws(() => open(envelope, Buffer.alloc(32, 8)));
  assert.throws(() => open(envelope, key, 'another-machine'));
  assert.throws(() => open({ ...envelope, version: 2 }));
  const bytes = Buffer.from(envelope.sealed, 'base64');
  bytes[20] ^= 1;
  assert.throws(() => open({ ...envelope, sealed: bytes.toString('base64') }));
  assert.deepEqual(open(envelope).report.asks[0].parts[0].who, { now: true, next: null });
});

test('revoking or narrowing permission while records are read sends nothing', async () => {
  for (const changed of [{ enabled: false }, { ...approval, askIds: [] }]) {
    let current = approval, sent = false;
    const result = await publishAsked({ policy: () => current, read: () => { current = changed; return record; }, send: () => { sent = true; }, key, machine, sequence: 1, now: () => at });
    assert.equal(result.sent, false);
    assert.equal(sent, false);
  }
});

test('invalid permission and delivery failure are explicit, not success-shaped', async () => {
  await assert.rejects(publishAsked({ policy: () => ({ enabled: true, fields: ['everything'], askIds: [] }) }), /Choose which asks/);
  await assert.rejects(publishAsked({ policy: () => approval, read: () => record, send: () => { throw new Error('relay unavailable'); }, key, machine, sequence: 1, now: () => at }), /relay unavailable/);
  assert.throws(() => sealAsked({ machine, sequence: 0, at, report: record }, key), /increasing sequence/);
});
