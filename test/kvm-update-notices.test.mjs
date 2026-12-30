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
  const cli = (reply, flags = []) => {
    const r = spawnSync(process.execPath, ['--import', './test/fixtures/kvm-plugin-cli.mjs', 'bin/housesitter.mjs', 'update-kvm', 'studio', '--quiet', ...flags], {
      cwd: path.join(import.meta.dirname, '..'), encoding: 'utf8', env: {
        ...process.env, HOME: home, USERPROFILE: home, HOUSESITTER_CONFIG: config, HOUSESITTER_JOB: 'deploy', NO_COLOR: '1',
        FAKE_PLUGIN: path.join(home, 'plugins/housesitter'), FAKE_UPDATE_NOTICES: notices, FAKE_UPDATE_REPLY: JSON.stringify(reply),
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
});
