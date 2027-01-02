import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PLUGIN_COMMAND } from '../src/kvm-plugin.mjs';
import { tellOfUpdates, updateKvm } from '../src/kvm-update.mjs';

const b = { want: { release: '0.6.230', files: { 'sitter.py': 'abcdef1234567890' } }, contents: {} };
const run = (reply, name = 'studio') => updateKvm({ name, b, ssh: async (command) => {
  if (command === PLUGIN_COMMAND) return { status: 0, stdout: '{"state":"missing"}' };
  return typeof reply === 'function' ? reply() : reply;
} });
const current = (name = 'studio') => run({ status: 0, stdout: '{"state":"current","failed_release":"0.6.229"}' }, name);
const retry = 'To try again: housesitter update-kvm studio';

const pluginRelease = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url))).version;
const pluginReply = (answer) => ({ status: 0, stdout: JSON.stringify(answer) });
const pluginCurrent = pluginReply({ state: 'current', installed: pluginRelease, missing: [], unresolved: [] });
const pluginUnknown = (reason) => pluginReply({ state: 'unknown', reason, diagnostic: 'fixture-private' });
function pluginUpdate(...replies) {
  let checks = 0, sitterChecks = 0;
  const result = updateKvm({ name: 'studio', b, ssh: async (command) => {
    if (command === PLUGIN_COMMAND) {
      const reply = replies[Math.min(checks++, replies.length - 1)];
      return typeof reply === 'function' ? reply() : reply;
    }
    sitterChecks++;
    return pluginReply({ state: 'current' });
  } });
  return { result, checks: () => checks, sitterChecks: () => sitterChecks };
}

for (const [label, reply, text, count] of [
  ['SSH disconnected', { status: 255, stderr: 'fixture-private' }, /SSH exited 255/, 2],
  ['SSH command failed', { status: 42, stderr: 'fixture-private' }, /SSH exited 42/, 1],
  ['SSH threw with an exit status', () => { throw Object.assign(new Error('fixture-private'), { code: 43 }); }, /SSH exited 43/, 1],
  ['SSH timed out', { status: null, error: new Error('fixture-private') }, /SSH ended without an exit status/, 2],
  ['folder busy', pluginUnknown('busy'), /plugins folder is busy/, 2],
  ['manifest missing', pluginUnknown('manifest-missing'), /plugin manifest is missing/, 1],
  ['manifest invalid', pluginUnknown('manifest-invalid'), /plugin manifest is invalid/, 1],
  ['permission denied', pluginUnknown('plugin-unreadable'), /plugin could not be read/, 1],
  ['answer is not JSON', { status: 0, stdout: 'fixture-private' }, /plugin answer could not be read/, 2],
  ['answer has an unrecognized reason', pluginUnknown('fixture-private'), /plugin answer could not be read/, 2],
]) {
  test(`plugin check reports ${label} without forwarding diagnostics`, async () => {
    const update = pluginUpdate(reply);
    const r = await update.result;
    const notices = [];
    const tell = async (notice) => { notices.push(notice); return { ok: true }; };
    const before = await tellOfUpdates([r], {}, tell);
    await tellOfUpdates([r], before, tell);
    assert.equal(r.ok, false);
    assert.equal(r.sitter.state, 'current');
    assert.equal(update.sitterChecks(), 1);
    assert.equal(update.checks(), count);
    assert.equal(notices.length, 1);
    for (const shown of [r.text, notices[0]]) {
      assert.match(shown, text);
      assert.match(shown, /housesitter update-kvm studio/);
    }
    assert.doesNotMatch(JSON.stringify({ r, before, notices }), /fixture-private/);
  });
}

for (const [label, reply] of [['a dropped connection', { status: 255 }], ['a busy folder', pluginUnknown('busy')], ['an empty reply', { status: 0, stdout: '' }]]) {
  test(`plugin check clears ${label} on retry without an alert`, async () => {
    const update = pluginUpdate(reply, pluginCurrent);
    const r = await update.result;
    assert.equal(r.ok, true);
    assert.equal(update.checks(), 2);
    assert.equal(update.sitterChecks(), 1);
    assert.deepEqual(await tellOfUpdates([r], {}, async () => assert.fail('transient failure was told')), {});
  });
}

test('only the recipient told about the plugin gets one recovery, even after routing changes', async () => {
  const calls = [];
  const send = (to, ok = true) => async (notice) => { calls.push({ to, notice }); return { ok }; };
  const route = (to, online = true) => Object.assign(send(to), {
    recipient: to, forRecipient: (original) => send(original, online),
  });
  const failed = await pluginUpdate(pluginUnknown('manifest-missing')).result;
  const stillFailed = await pluginUpdate(pluginUnknown('manifest-invalid')).result;
  const good = await pluginUpdate(pluginCurrent).result;
  let state = await tellOfUpdates([failed], {}, route('caretaker'));
  state = await tellOfUpdates([stillFailed], state, route('caretaker'));
  state = await tellOfUpdates([await current()], state, route('bystander'));
  state = await tellOfUpdates([good], state, route('bystander', false));
  state = await tellOfUpdates([good], state, route('bystander'));
  state = await tellOfUpdates([good], state, route('bystander'));
  assert.deepEqual(state, {});
  assert.deepEqual(calls.map(({ to }) => to), Array(4).fill('caretaker'));
  assert.match(calls[0].notice, /manifest is missing/);
  assert.match(calls[1].notice, /manifest is invalid/);
  assert.match(calls[3].notice, /plugin is up to date again/);
  assert.equal(calls[2].notice, calls[3].notice);
});

function pluginOutbox() {
  const attempts = [], receipts = new Map(), online = new Set();
  const route = (to) => Object.assign(async (text, { inboundKey } = {}) => {
    attempts.push({ to, text, inboundKey });
    if (online.has(to)) receipts.set(inboundKey, to);
    return { ok: online.has(to) };
  }, { recipient: to, forRecipient: route, received: (key) => receipts.get(key) === to });
  return { attempts, receipts, online, route };
}

test('a late plugin failure receipt and an interrupted recovery retain the same recipient and identity', async () => {
  const { attempts, receipts, online, route } = pluginOutbox();
  const failed = await pluginUpdate(pluginUnknown('manifest-missing')).result;
  const good = await pluginUpdate(pluginCurrent).result;
  let saved;
  const save = (next) => { saved = JSON.parse(JSON.stringify(next)); };
  await tellOfUpdates([failed], {}, route('caretaker'), undefined, undefined, save);
  assert.equal(attempts.length, 1);
  receipts.set(attempts[0].inboundKey, 'caretaker');
  const stillFailed = await tellOfUpdates([failed], saved, route('bystander'));
  assert.equal(attempts.length, 1, 'a late receipt suppresses the same fault after rerouting');
  await tellOfUpdates([good], stillFailed, route('bystander'), undefined, undefined, save);
  assert.equal(attempts.length, 2);
  assert.match(attempts[1].text, /plugin is up to date again/);
  receipts.set(attempts[1].inboundKey, 'caretaker');
  online.add('bystander');
  const nextVersion = { ...good, plugin: { ...good.plugin, installed: '99.0.0', release: '99.0.0' } };
  assert.deepEqual(await tellOfUpdates([nextVersion], saved, route('bystander')), {});
  assert.deepEqual(attempts.map(({ to }) => to), ['caretaker', 'caretaker']);
});

test('a late plugin-only receipt cannot acknowledge a new sitter failure', async () => {
  const { attempts, receipts, online, route } = pluginOutbox();
  const failed = await pluginUpdate(pluginUnknown('manifest-missing')).result;
  const before = await tellOfUpdates([failed], {}, route('caretaker'));
  receipts.set(attempts[0].inboundKey, 'caretaker');
  online.add('caretaker');
  const both = { ...failed, text: `${failed.text}. The sitter took no look`, whys: { ...failed.whys, sitter: 'look' } };
  await tellOfUpdates([both], before, route('caretaker'));
  assert.equal(attempts.length, 2);
  assert.notEqual(attempts[0].inboundKey, attempts[1].inboundKey);
  assert.match(attempts[1].text, /sitter took no look/);
});

test('a late combined receipt covers both failures and routes both recoveries', async () => {
  const { attempts, receipts, online, route } = pluginOutbox();
  const plugin = await pluginUpdate(pluginUnknown('manifest-missing')).result;
  const both = { ...plugin, text: `${plugin.text}. The sitter took no look`, whys: { ...plugin.whys, sitter: 'look' } };
  const before = await tellOfUpdates([both], {}, route('caretaker'));
  receipts.set(attempts[0].inboundKey, 'caretaker');
  online.add('caretaker');
  const stillFailed = await tellOfUpdates([both], before, route('caretaker'));
  assert.equal(attempts.length, 1, 'neither failure should be repeated');
  const good = await pluginUpdate(pluginCurrent).result;
  assert.deepEqual(await tellOfUpdates([good], stillFailed, route('bystander')), {});
  assert.deepEqual(attempts.slice(1).map(({ to }) => to), ['caretaker', 'caretaker']);
  assert.match(attempts[1].text, /sitter is up to date again/);
  assert.match(attempts[2].text, /plugin is up to date again/);
});

test('a combined alert checkpoint retains both recipients after an interruption', async () => {
  const { attempts, online, route } = pluginOutbox();
  const plugin = await pluginUpdate(pluginUnknown('manifest-missing')).result;
  const both = { ...plugin, whys: { ...plugin.whys, sitter: 'look' } };
  online.add('caretaker');
  let saved;
  await assert.rejects(tellOfUpdates([both], {}, route('caretaker'), undefined, undefined, (next) => {
    saved = JSON.parse(JSON.stringify(next));
    if (attempts.length) throw new Error('test interruption');
  }), /test interruption/);
  const good = await pluginUpdate(pluginCurrent).result;
  assert.deepEqual(await tellOfUpdates([good], saved, route('bystander')), {});
  assert.deepEqual(attempts.map(({ to }) => to), ['caretaker', 'caretaker', 'caretaker']);
  assert.match(attempts[1].text, /sitter is up to date again/);
  assert.match(attempts[2].text, /plugin is up to date again/);
});

test('a late receipt from before confirmed recovery does not hide a new episode', async () => {
  const { attempts, receipts, online, route } = pluginOutbox();
  const missing = await pluginUpdate(pluginUnknown('manifest-missing')).result;
  const good = await pluginUpdate(pluginCurrent).result;
  let state = await tellOfUpdates([missing], {}, route('caretaker'));
  state = await tellOfUpdates([good], state, route('caretaker'));
  receipts.set(attempts[0].inboundKey, 'caretaker');
  online.add('caretaker');
  state = await tellOfUpdates([missing], state, route('caretaker'));
  assert.equal(attempts.length, 2);
  assert.match(attempts[1].text, /manifest is missing/);
  assert.notEqual(attempts[1].inboundKey, attempts[0].inboundKey);
  assert.deepEqual(await tellOfUpdates([good], state, route('caretaker')), {});
});

test('an older plugin receipt cannot hide a diagnosis that recurs after a different alert', async () => {
  const { attempts, receipts, online, route } = pluginOutbox();
  const missing = await pluginUpdate(pluginUnknown('manifest-missing')).result;
  const invalid = await pluginUpdate(pluginUnknown('manifest-invalid')).result;
  let state = await tellOfUpdates([missing], {}, route('caretaker'));
  online.add('caretaker');
  state = await tellOfUpdates([invalid], state, route('caretaker'));
  receipts.set(attempts[0].inboundKey, 'caretaker');
  state = await tellOfUpdates([missing], state, route('caretaker'));
  await tellOfUpdates([missing], state, route('caretaker'));
  assert.equal(attempts.length, 3);
  assert.match(attempts[2].text, /manifest is missing/);
  assert.notEqual(attempts[2].inboundKey, attempts[0].inboundKey);
});

test('a late receipt cannot acknowledge a recurrence even if its predecessor also recurred', async () => {
  const { attempts, receipts, online, route } = pluginOutbox();
  const missing = await pluginUpdate(pluginUnknown('manifest-missing')).result;
  const invalid = await pluginUpdate(pluginUnknown('manifest-invalid')).result;
  const unreadable = await pluginUpdate(pluginUnknown('plugin-unreadable')).result;
  online.add('caretaker');
  let state = await tellOfUpdates([missing], {}, route('caretaker'));
  online.delete('caretaker');
  state = await tellOfUpdates([invalid], state, route('caretaker'));
  online.add('caretaker');
  state = await tellOfUpdates([unreadable], state, route('caretaker'));
  state = await tellOfUpdates([missing], state, route('caretaker'));
  receipts.set(attempts[1].inboundKey, 'caretaker');
  await tellOfUpdates([invalid], state, route('caretaker'));
  assert.equal(attempts.length, 5);
  assert.match(attempts[4].text, /manifest is invalid/);
  assert.notEqual(attempts[4].inboundKey, attempts[1].inboundKey);
});

test('a combined warning reaching a prior sitter recipient still retries the configured recipient', async () => {
  const { attempts, online, route } = pluginOutbox();
  const plugin = await pluginUpdate(pluginUnknown('manifest-invalid')).result;
  const both = { ...plugin, whys: { ...plugin.whys, sitter: 'look' } };
  online.add('caretaker');
  const before = { studio: { since: null, told: { sitter: 'look prior' }, recoveredRecipients: ['caretaker'] } };
  const state = await tellOfUpdates([both], before, route('bystander'));
  online.add('bystander');
  await tellOfUpdates([both], state, route('bystander'));
  assert.deepEqual(attempts.map(({ to }) => to), ['caretaker', 'bystander', 'bystander']);
  assert.equal(attempts[1].inboundKey, attempts[2].inboundKey);
});

test('a late acknowledgment follows the same recipient when they become configured', async () => {
  const { attempts, receipts, online, route } = pluginOutbox();
  const plugin = await pluginUpdate(pluginUnknown('manifest-invalid')).result;
  const both = { ...plugin, whys: { ...plugin.whys, sitter: 'look' } };
  const before = { studio: { since: null, told: { sitter: 'look prior' }, recoveredRecipients: ['caretaker'] } };
  let state = await tellOfUpdates([both], before, route('bystander'));
  receipts.set(attempts[0].inboundKey, 'caretaker');
  state = await tellOfUpdates([both], state, route('bystander'));
  online.add('caretaker');
  await tellOfUpdates([both], state, route('caretaker'));
  assert.deepEqual(attempts.map(({ to }) => to), ['caretaker', 'bystander', 'bystander']);
});

test('a late joint receipt recovers both components for a recipient who is no longer configured', async () => {
  const { attempts, receipts, online, route } = pluginOutbox();
  const plugin = await pluginUpdate(pluginUnknown('manifest-invalid')).result;
  const both = { ...plugin, whys: { ...plugin.whys, sitter: 'look' } };
  const before = { studio: { since: null, told: { sitter: 'look prior' }, recoveredRecipients: ['caretaker'] } };
  let state = await tellOfUpdates([both], before, route('bystander'));
  state = await tellOfUpdates([plugin], state, route('bystander'));
  receipts.set(attempts[0].inboundKey, 'caretaker');
  online.add('caretaker');
  const good = await pluginUpdate(pluginCurrent).result;
  await tellOfUpdates([good], state, route('bystander'));
  const recoveries = attempts.filter(({ text }) => /up to date again/.test(text));
  assert.deepEqual(recoveries.map(({ to }) => to), ['caretaker', 'caretaker']);
  assert.match(recoveries[0].text, /sitter is up to date again/);
  assert.match(recoveries[1].text, /plugin is up to date again/);
});

test('plugin recovery preserves a pending sitter receipt until the sitter is current', async () => {
  const { attempts, receipts, online, route } = pluginOutbox();
  const plugin = await pluginUpdate(pluginUnknown('manifest-invalid')).result;
  const good = await pluginUpdate(pluginCurrent).result;
  online.add('caretaker');
  let state = await tellOfUpdates([plugin], {}, route('caretaker'));
  online.delete('caretaker');
  const sitterFailure = { sitter: 'look' };
  state = await tellOfUpdates([{ ...plugin, whys: { ...plugin.whys, ...sitterFailure } }], state, route('caretaker'));
  online.add('caretaker');
  state = await tellOfUpdates([{ ...good, sitter: { state: 'behind' }, whys: sitterFailure }], state, route('bystander'));
  receipts.set(attempts[1].inboundKey, 'caretaker');
  assert.deepEqual(await tellOfUpdates([good], state, route('bystander')), {});
  assert.equal(attempts.filter(({ text }) => /sitter is up to date again/.test(text)).length, 1);
  assert.equal(attempts.filter(({ text }) => /plugin is up to date again/.test(text)).length, 1);
});

test('a confirmed legacy recovery is saved before attempting another recipient', async () => {
  const missing = await pluginUpdate(pluginUnknown('manifest-missing')).result;
  const invalid = await pluginUpdate(pluginUnknown('manifest-invalid')).result;
  const good = await pluginUpdate(pluginCurrent).result;
  const heard = [];
  let interrupted = false, saved;
  const route = (to) => Object.assign(async (text) => {
    if (interrupted && to === 'bystander') throw new Error('test interruption');
    if (/up to date again/.test(text)) heard.push(to);
    return { ok: true };
  }, { recipient: to, forRecipient: route });
  let state = await tellOfUpdates([missing], {}, route('caretaker'));
  state = await tellOfUpdates([invalid], state, route('bystander'));
  interrupted = true;
  await assert.rejects(tellOfUpdates([good], state, route('bystander'), undefined, undefined, (next) => {
    saved = JSON.parse(JSON.stringify(next));
  }), /test interruption/);
  interrupted = false;
  assert.deepEqual(await tellOfUpdates([good], saved, route('bystander')), {});
  assert.deepEqual(heard, ['caretaker', 'bystander']);
});

test('an offline recipient with a pending plugin recovery does not hide a recurrence from another', async () => {
  const { attempts, online, route } = pluginOutbox();
  const missing = await pluginUpdate(pluginUnknown('manifest-missing')).result;
  const invalid = await pluginUpdate(pluginUnknown('manifest-invalid')).result;
  const good = await pluginUpdate(pluginCurrent).result;
  online.add('caretaker');
  online.add('bystander');
  let state = await tellOfUpdates([missing], {}, route('caretaker'));
  state = await tellOfUpdates([invalid], state, route('bystander'));
  online.delete('bystander');
  state = await tellOfUpdates([good], state, route('caretaker'));
  state = await tellOfUpdates([invalid], state, route('caretaker'));
  online.add('bystander');
  state = await tellOfUpdates([good], state, route('caretaker'));
  assert.deepEqual(await tellOfUpdates([good], state, route('caretaker')), {});
  assert.equal(attempts.filter(({ to, text }) => to === 'caretaker' && /plugin is up to date again/.test(text)).length, 2);
  assert.equal(attempts.filter(({ to, text }) => to === 'caretaker' && /manifest is invalid/.test(text)).length, 1);
  const bystanderRecoveries = attempts.filter(({ to, text }) => to === 'bystander' && /plugin is up to date again/.test(text));
  assert.equal(bystanderRecoveries.length, 2);
  assert.equal(bystanderRecoveries[0].inboundKey, bystanderRecoveries[1].inboundKey);
});

for (const status of [42, 255]) {
  test(`SSH exit ${status} keeps its last error line in the log and notice`, async () => {
    const r = await run({ status, stderr: 'earlier error\nprocess could not be started\n\n' });
    const text = status === 255
      ? `studio's KVM did not answer over SSH, so it was not updated (SSH exited 255: process could not be started). ${retry}`
      : `studio's KVM: its sitter could not be updated (SSH exited 42: process could not be started). ${retry}`;
    assert.equal(r.text, text);
    assert.equal(r.ok, false);
    assert.equal(r.later, status === 255);
    const notices = [];
    const tell = async (s) => { notices.push(s); return { ok: true }; };
    const before = await tellOfUpdates([r], {}, tell, 1);
    await tellOfUpdates([r], before, tell, 86400002);
    assert.deepEqual(notices, [`${text}.${status === 255 ? ' It has waited a day.' : ''}`]);
    assert.equal(`${r.later ? '○' : '✗'} ${r.text}`, `${status === 255 ? '○' : '✗'} ${text}`);
  });
}

test('an unreadable answer is named without echoing the answer or parser error', async () => {
  const r = await run({ status: 0, stdout: `not JSON: ${'password'}=${'made-up-password'}` });
  const text = `studio's KVM: its sitter could not be updated (the answer could not be read). ${retry}`;
  assert.equal(r.text, text);
  const notices = [];
  await tellOfUpdates([r], {}, async (s) => { notices.push(s); return { ok: true }; });
  assert.deepEqual(notices, [`${text}.`]);
  assert.doesNotMatch(JSON.stringify(r), /made-up-password|not JSON/);
});

test('a rejected SSH call keeps its exit status and safe error, and a process without a status says so', async () => {
  const rejected = await run(() => Promise.reject(Object.assign(new Error('first line\nprocess could not be started'), { status: 42 })));
  assert.match(rejected.text, /\(SSH exited 42: process could not be started\)/);
  const noStatus = await run({ status: null, stderr: 'process timed out' });
  assert.match(noStatus.text, /\(SSH ended without an exit status: process timed out\)/);
  const noError = await run({ status: 42 });
  assert.match(noError.text, /\(SSH exited 42: no error text\)/);
});

test('secrets, keys, paths and addresses on the last error line never reach results or notices', async () => {
  const credentials = [
    `${'password'}=${'made-up-password'}`, `${'api-key'}=${'made-up-key'}`, `${'Authorization'}: ${'Bearer'} ${'made-up-token'}`,
    `github_pat_${'a'.repeat(30)}`, `ssh-ed25519 ${'A'.repeat(48)} synthetic@host`,
    `${'https'}://${'synthetic'}:${'made-up-password'}@kvm.example.test/key`, 'synthetic@kvm.example.test',
    '192.0.2.7', '[2001:db8::7]', '/tmp/made-up/.ssh/id_ed25519', 'kvm.example.test',
    `-----BEGIN OPENSSH PRIVATE KEY-----\n${'B'.repeat(64)}\n-----END OPENSSH PRIVATE KEY-----`,
  ];
  for (const credential of credentials) {
    const r = await run({ status: 42, stderr: `earlier confidential detail\nfailed: ${credential}\n` });
    const notices = [];
    const state = await tellOfUpdates([r], {}, async (s) => { notices.push(s); return { ok: true }; });
    const shown = JSON.stringify({ r, notices, state });
    assert.match(r.text, /SSH exited 42: failed: .*?\[redacted\]/, credential);
    assert.doesNotMatch(shown, /made-up|synthetic@|github_pat_|ssh-ed25519|192\.0\.2\.7|2001:db8|kvm\.example\.test|PRIVATE KEY|A{48}|B{64}|earlier confidential/);
  }
});

test('redaction precedes truncation and terminal escapes cannot reveal a last-line secret', async () => {
  for (const stderr of [
    `${'token'}=${'x'.repeat(600)}\n`,
    '\x1b[31mpassword="made-up password"\x1b[0m\n',
    `${'password'}="first line\nmade-up-password"\n`,
    `${'password'}="first line\nmade-up-password\n`,
    `${'pa'}\x00${'ssword'}=${'made-up-password'}\n`,
    `${'password'}=first-line\nmade-up-password\n`,
    `${'Authorization'}: Token ${'made-up-password'}\n`,
    'ssh: Could not resolve hostname made-up-host: Name or service not known\n',
    'identity file "/tmp/made-up folder/key" not accessible\n',
    '\x1b]0;made-up-title\x07process could not be started\n',
  ]) {
    const r = await run({ status: 42, stderr });
    assert.match(r.text, /SSH exited 42:/);
    assert.doesNotMatch(JSON.stringify(r), /made-up|x{20}|\\u001b|\\u0007/);
    assert.ok(r.text.length < 500);
  }
});

test('an interrupted update is still read again, and only a confirmed answer replaces its error', async () => {
  const replies = [
    { status: 0, stdout: '{"state":"behind","changed":["sitter.py"]}' },
    { status: 42, stderr: 'process could not be started' },
    { status: 0, stdout: '{"state":"current"}' },
  ];
  const r = await run(() => replies.shift());
  assert.equal(replies.length, 0);
  assert.equal(r.ok, true, r.text);
  assert.doesNotMatch(r.text, /SSH|could not/);
  for (const reply of [
    { status: 255, stderr: 'connection lost' },
    { status: 0, stdout: 'unreadable' },
    { status: 0, stdout: '{"state":"behind","changed":["sitter.py"]}' },
    { status: 0, stdout: '{"state":"behind","changed":["sitter.py"],"failed":true}' },
    { status: 0, stdout: '{"state":"missing"}' },
  ]) {
    const replies = [
      { status: 0, stdout: '{"state":"behind","changed":["sitter.py"]}' },
      { status: 42, stderr: 'process could not be started' },
      reply,
    ];
    const failed = await run(() => replies.shift());
    assert.match(failed.text, /SSH exited 42: process could not be started/);
    assert.equal(failed.later, false);
  }
});

test('only a recipient told of a sitter failure hears one recovery, also in the quiet deploy log', async () => {
  const outboxes = { caretaker: [], bystander: [] }, log = [];
  const tell = async (s) => { outboxes.caretaker.push(s); return { ok: true }; };
  const failed = await run({ status: 42, stderr: 'process could not be started' });
  let state = await tellOfUpdates([failed], {}, tell);
  state = await tellOfUpdates([await current(), await current('workshop')], state, tell, undefined, (s) => log.push(s));
  const recovery = "studio's KVM: its sitter is up to date again with release 0.6.230.";
  assert.deepEqual(outboxes.caretaker, [`${failed.text}.`, recovery]);
  assert.deepEqual(outboxes.bystander, []);
  assert.deepEqual(log, [recovery]);
  assert.deepEqual(state, {});
  await tellOfUpdates([await current()], state, tell, undefined, (s) => log.push(s));
  assert.equal(outboxes.caretaker.length, 2);
  assert.deepEqual(log, [recovery]);
});

test('confirmed in-progress and rollback states keep their guidance and the interrupted attempt diagnostic', async () => {
  for (const [status, read, why, later, guidance] of [
    [255, { waiting: 'it is still being updated' }, 'waiting', true, /not updated yet: it is still being updated/],
    [null, { rollback: true }, 'look', false, /waiting to put the old one back/],
  ]) {
    const replies = [
      { status: 0, stdout: '{"state":"behind","changed":["sitter.py"]}' },
      { status, stderr: 'process was interrupted' },
      { status: 0, stdout: JSON.stringify({ state: 'behind', changed: ['sitter.py'], ...read }) },
    ];
    const r = await run(() => replies.shift());
    assert.equal(r.whys.sitter, why);
    assert.equal(r.later, later);
    assert.match(r.text, guidance);
    assert.match(r.text, /SSH (?:exited 255|ended without an exit status): process was interrupted/);
  }
});

test('failed failure delivery earns no recovery; failed recovery delivery keeps the state to retry', async () => {
  const failed = await run({ status: 42, stderr: 'process could not be started' });
  const notTold = await tellOfUpdates([failed], {}, async () => ({ ok: false }));
  await tellOfUpdates([await current()], notTold, async () => assert.fail('no failure was delivered'));
  const before = await tellOfUpdates([failed], {}, async () => ({ ok: true }));
  const log = [];
  const pending = await tellOfUpdates([await current()], before, async () => ({ ok: false }), undefined, (s) => log.push(s));
  assert.deepEqual(pending, before);
  assert.deepEqual(log, []);
  assert.deepEqual(await tellOfUpdates([await current()], pending, async () => ({ ok: true })), {});
});

test('a changed recipient does not get recovery for someone else, and each successful delivery is cleared', async () => {
  const outboxes = { caretaker: [], bystander: [] };
  let refused = false;
  const recipient = (name) => Object.assign(async (s) => {
    if (name === 'bystander' && refused) return { ok: false };
    outboxes[name].push(s);
    return { ok: true };
  }, { recipient: name, forRecipient: recipient });
  const failed = await run({ status: 42, stderr: 'process could not be started' });
  let state = await tellOfUpdates([failed], {}, recipient('caretaker'));
  state = await tellOfUpdates([await current()], state, recipient('bystander'));
  assert.equal(outboxes.caretaker.length, 2);
  assert.deepEqual(outboxes.bystander, []);
  assert.deepEqual(state, {});
  state = await tellOfUpdates([failed], {}, recipient('caretaker'));
  state = await tellOfUpdates([await run({ status: 43, stderr: 'process could not be started' })], state, recipient('bystander'));
  refused = true;
  state = await tellOfUpdates([await current()], state, recipient('caretaker'));
  assert.deepEqual(state.studio.sitterRecipients, ['bystander']);
  const heard = outboxes.caretaker.length;
  refused = false;
  state = await tellOfUpdates([await current()], state, recipient('caretaker'));
  assert.equal(outboxes.caretaker.length, heard);
  assert.deepEqual(state, {});
  assert.equal(outboxes.bystander.length, 2);
  state = await tellOfUpdates([failed], {}, recipient('caretaker'));
  state = await tellOfUpdates([await run({ status: 43, stderr: 'process could not be started' })], state, recipient('bystander'));
  refused = true;
  state = await tellOfUpdates([await current()], state, recipient('caretaker'));
  const again = outboxes.caretaker.length;
  state = await tellOfUpdates([await run({ status: 43, stderr: 'process could not be started' })], state, recipient('bystander'));
  assert.equal(outboxes.caretaker.length, again + 1, 'a recipient who heard recovery hears a recurring failure');
  assert.ok(state.studio.sitterRecipients.includes('caretaker'));
});

test('a recurring changed failure is sent once when the configured recipient already heard recovery', async () => {
  const outboxes = { caretaker: [], bystander: [] };
  let refuseRecovery = false;
  const recipient = (name) => Object.assign(async (text) => {
    if (name === 'bystander' && refuseRecovery) return { ok: false };
    outboxes[name].push(text);
    return { ok: true };
  }, { recipient: name, forRecipient: recipient });
  let state = await tellOfUpdates([await run({ status: 42, stderr: 'process could not be started' })], {}, recipient('caretaker'));
  state = await tellOfUpdates([await run({ status: 43, stderr: 'process could not be started' })], state, recipient('bystander'));
  refuseRecovery = true;
  state = await tellOfUpdates([await current()], state, recipient('caretaker'));
  const heard = outboxes.caretaker.length;
  const failed = await run({ status: 44, stderr: 'process could not be started' });
  state = await tellOfUpdates([failed], state, recipient('caretaker'));
  assert.deepEqual(outboxes.caretaker.slice(heard), [`${failed.text}.`]);
  assert.deepEqual(state.studio.sitterRecipients.sort(), ['bystander', 'caretaker']);
  assert.equal(state.studio.recoveredRecipients, undefined);
});

test('legacy state with no recipient never guesses who should hear recovery', async () => {
  const tell = Object.assign(async () => assert.fail('the original recipient is unknown'), { recipient: 'bystander' });
  const before = { studio: { told: { sitter: 'look abcdef123456' }, since: null } };
  const log = [];
  assert.deepEqual(await tellOfUpdates([await current()], before, tell, undefined, (s) => log.push(s)), {});
  assert.deepEqual(log, ["studio's KVM: its sitter is up to date again with release 0.6.230."]);
});

test('unknown, absent and newer sitters are not recovery, and partial recovery keeps other failures', async () => {
  const before = { studio: { told: { sitter: 'look abcdef123456', plugin: 'behind' }, since: null } };
  for (const reply of [{ status: 255 }, { status: 42 }, { status: 0, stdout: 'unreadable' }, { status: 0, stdout: '{"state":"newer"}' }]) {
    const state = await tellOfUpdates([await run(reply)], before, async () => ({ ok: true }), 1);
    assert.ok(state.studio.told.sitter, JSON.stringify(reply));
  }
  assert.deepEqual(await tellOfUpdates([], before, async () => assert.fail('absent machine')), before);
  const r = { ...await current(), ok: false, whys: { plugin: 'behind' } }, notices = [];
  const state = await tellOfUpdates([r], before, async (s) => { notices.push(s); return { ok: true }; });
  assert.deepEqual(notices, ["studio's KVM: its sitter is up to date again with release 0.6.230."]);
  assert.deepEqual(state, { studio: { told: { plugin: 'behind' }, since: null } });
});

test('the isolated quiet deploy CLI logs failure and recovery, without breaking JSON output', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'update-notices-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const config = path.join(home, 'config.json'), notices = path.join(home, 'notices.jsonl');
  fs.writeFileSync(config, JSON.stringify({ macs: { studio: { kvm: { endpoints: [{ url: 'https://studio.example.invalid', fallback: true }] } } } }));
  const cli = (reply, flags = [], plugin, agent) => {
    if (agent) {
      const cfg = JSON.parse(fs.readFileSync(config, 'utf8'));
      fs.writeFileSync(config, JSON.stringify({ ...cfg, fleet: { tell: agent } }));
    }
    const r = spawnSync(process.execPath, ['--import', './test/fixtures/kvm-plugin-cli.mjs', 'bin/housesitter.mjs', 'update-kvm', 'studio', '--quiet', ...flags], {
      cwd: path.join(import.meta.dirname, '..'), encoding: 'utf8', env: {
        ...process.env, HOME: home, USERPROFILE: home, HOUSESITTER_CONFIG: config, HOUSESITTER_JOB: 'deploy', NO_COLOR: '1',
        FAKE_PLUGIN: path.join(home, 'plugins/housesitter'), FAKE_UPDATE_NOTICES: notices, FAKE_UPDATE_REPLY: JSON.stringify(reply),
        ...(plugin ? { FAKE_PLUGIN_REPLY: JSON.stringify(plugin) } : {}),
      },
    });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stderr, '');
    return r.stdout;
  };
  const failed = { status: 42, stderr: 'process could not be started' };
  const text = `studio's KVM: its sitter could not be updated (SSH exited 42: process could not be started). ${retry}`;
  assert.equal(cli(failed).trim(), `✗ ${text}`);
  const version = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '../package.json'))).version;
  const recovery = `studio's KVM: its sitter is up to date again with release ${version}.`;
  const good = { status: 0, stdout: '{"state":"current"}' };
  assert.equal(cli(good).trim(), `✓ ${recovery}`);
  assert.equal(cli(good), '');
  assert.equal(JSON.parse(cli(failed, ['--json'])).ok, false);
  assert.equal(JSON.parse(cli(good, ['--json'])).ok, true);
  const sent = fs.readFileSync(notices, 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(sent, [text + '.', recovery, text + '.', recovery].map((text) => ({ recipient: 'caretaker', text })));

  const pluginFailure = cli(good, [], pluginUnknown('manifest-invalid'), 'caretaker').trim();
  assert.match(pluginFailure, /^✗ .*plugin manifest is invalid/);
  assert.doesNotMatch(pluginFailure, /fixture-private/);
  const pluginRecovery = `studio's KVM: its Housesitter plugin is up to date again at ${pluginRelease}.`;
  assert.equal(cli(good, [], pluginCurrent, 'bystander').trim(), `✓ ${pluginRecovery}`);
  assert.equal(cli(good, [], pluginCurrent, 'bystander'), '');
  const all = fs.readFileSync(notices, 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(all.slice(sent.length), [
    { recipient: 'caretaker', text: pluginFailure.slice(2) + '.' },
    { recipient: 'caretaker', text: pluginRecovery },
  ]);
});
