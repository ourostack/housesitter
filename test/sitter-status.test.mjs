import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readSitterStatus, sitterClient } from '../src/sitter.mjs';
import { gistClient } from '../src/outbox.mjs';

const host = 'demo-kvm.example.ts.net';
const mac = { name: 'studio', kvm: { endpoints: [{ url: `https://${host}` }] } };
const timeout = `ssh: connect to host ${host} port 22: Operation timed out`;
const privateDetails = /synthetic-(?:private|token|password|quoted|owner|key|clipboard|access|client|credential)|truncated credential|Synthetic|Owner|Private Key|SYNTHETIC_CLIENT|controller key|Brien|c3ludGhldGljOnNlY3JldA==|ghp_|PRIVATE KEY|\\u001b/;
const answerWith = (ssh, config = mac) => readSitterStatus(config, { deps: { secrets: {}, ssh } });
const reply = (result, extra = {}) => ({ status: 0, stdout: JSON.stringify({ ok: true, result }), ...extra });

test('a failing SSH stand-in preserves the timeout instead of reporting no status yet', async (t) => {
  const answer = await sitterClient(mac, { deps: {
    secrets: {},
    ssh: async () => ({ status: 255, stdout: '', stderr: `${timeout}\n` }),
  } }).status();
  t.diagnostic(JSON.stringify(answer));
  assert.equal(answer.status, null);
  assert.equal(answer.via, null);
  assert.match(answer.errors.join('; '), /Operation timed out/);
  assert.doesNotMatch(answer.errors.join('; '), /no status yet/);
});

test('thrown, failed, empty and malformed SSH reads remain unknown with their safe reason', async () => {
  for (const [ssh, reason] of [
    [async () => { throw new Error('SSH stand-in threw: Connection reset by peer'); }, /Connection reset by peer/],
    [async () => ({ status: 255, stdout: reply({ state: 'healthy' }).stdout, stderr: timeout }), /Operation timed out/],
    [async () => ({ status: null, error: new Error('spawnSync /usr/bin/ssh ETIMEDOUT') }), /ETIMEDOUT/],
    [async () => ({ status: 0, stdout: '', stderr: '' }), /empty SSH reply/],
    [async () => ({ status: 0, stdout: 'not JSON' }), /invalid JSON reply/],
    [async () => ({ status: 0, stdout: '{"ok":false,"result":"status file is unreadable"}' }), /status file is unreadable/],
    [async () => ({ status: 1, stdout: '{"ok":false,"result":"status file is unreadable"}' }), /status file is unreadable/],
    [async () => reply(null), /no status yet/],
    ...[{}, [], 'healthy', { ok: false }, { state: '' }].map((s) => [async () => reply(s), /invalid sitter status/]),
    [async () => ({ status: 0, stdout: '{"ok":"true","result":{"state":"healthy"}}' }), /status read failed/],
  ]) {
    const answer = await answerWith(ssh);
    assert.equal(answer.status, null);
    assert.equal(answer.via, null);
    assert.equal(answer.reading.state, 'unknown');
    assert.equal(answer.reading.next, 'housesitter doctor studio');
    assert.match(answer.errors.join('; '), reason);
    assert.deepEqual(answer.reading.errors, answer.errors);
  }
});

test('unconfigured, configured without a usable key, and construction failure are distinct', async () => {
  const none = await readSitterStatus({ name: 'studio' }, { deps: { secrets: {} } });
  assert.equal(none.reading.state, 'unconfigured');
  assert.equal(none.reading.next, 'housesitter adopt studio');
  assert.deepEqual(none.errors, []);
  const missing = await readSitterStatus({ ...mac, kvm: { ...mac.kvm, ssh_key: path.join(process.env.TMPDIR, 'absent-key') } }, { deps: { secrets: {} } });
  assert.equal(missing.reading.state, 'unknown');
  assert.match(missing.errors.join('; '), /configured SSH key is unavailable/);
  const thrown = await readSitterStatus(mac, { deps: { get secrets() { throw new Error('synthetic client construction failure'); } } });
  assert.equal(thrown.reading.state, 'unknown');
  assert.match(thrown.errors.join('; '), /synthetic client construction failure/);
  for (const [kvm, reason] of [[{ ...mac.kvm, ssh_key: 7 }, /configured SSH key must be a path/],
    [{ endpoints: [{ url: 'not a URL' }] }, /invalid KVM endpoint URL/],
    ...[0, false].map((ssh_key) => [{ ssh_key }, /configured SSH key must be a path/])]) {
    const invalid = await readSitterStatus({ ...mac, kvm }, { deps: { secrets: {} } });
    assert.equal(invalid.reading.state, 'unknown');
    assert.match(invalid.errors.join('; '), reason);
  }
});

test('safe status diagnostics retain the cause without credentials, private paths or terminal controls', async () => {
  const samples = [
    `-----BEGIN OPENSSH PRIVATE KEY-----
synthetic-private-material
-----END OPENSSH PRIVATE KEY-----`,
    'token=synthetic-token password=synthetic-password ghp_abcdefghijklmnopqrstuvwxyz0123456789',
    '{"password": "synthetic-quoted password", "access_token":"synthetic-access-value","client_secret":"synthetic-client-value"}',
    '{"password":"synthetic truncated credential',
    'password="synthetic truncated credential',
    '{"password":"synthetic truncated credential\\',
    "password='synthetic truncated credential\\",
    'Load key "/Users/Synthetic Owner/.ssh/Private Key": Permission denied',
    'Load key "C:\\Users\\synthetic-owner\\.ssh\\synthetic-key": Permission denied',
    'Load key "C:\\Users\\O\'Brien\\SYNTHETIC_CLIENT\\.ssh\\controller key": Permission denied',
    'Connection reset: api-key=synthetic-key',
    'Authorization: Basic c3ludGhldGljOnNlY3JldA==',
    ...['token', 'NTLM', 'Negotiate'].map((scheme) => `Authorization: ${scheme} synthetic-credential-material`),
    'Authorization=Basic c3ludGhldGljOnNlY3JldA==',
    'Authorization = Bearer synthetic-credential-material',
    'proxy-authorization = Basic c3ludGhldGljOnNlY3JldA==',
    ...['HTTP_AUTHORIZATION', 'authorization_header'].flatMap((name) =>
      [':', '='].map((delimiter) => `${name}${delimiter}Basic c3ludGhldGljOnNlY3JldA==`)),
    'api-key=Basic c3ludGhldGljOnNlY3JldA==',
    'access_token=Bearer synthetic-credential-material',
    'Warning: Identity file /Users/Synthetic Owner/.ssh/controller key not accessible: No such file or directory.',
    'Warning: Identity file C:\\Users\\Synthetic Owner\\.ssh\\controller key not accessible: No such file or directory.',
    "Load key /Users/O'Brien/SYNTHETIC_CLIENT/.ssh/controller key: Permission denied",
    "Warning: Identity file C:\\Users\\O'Brien\\SYNTHETIC_CLIENT\\.ssh\\controller key not accessible: No such file or directory.",
    "ENOENT: no such file or directory, open '/Users/Synthetic O'Brien/.ssh/controller key'",
    "ENOENT: no such file or directory, open 'C:\\Users\\Synthetic O'Brien\\.ssh\\controller key'",
    'synthetic-owner@example.invalid \x1b]52;c;synthetic-clipboard\x07\x1b[31mred\x1b[0m',
    'bounded diagnostic '.repeat(1000),
  ];
  for (const sample of samples) {
    const sensitive = `${timeout}\n${sample}`;
    for (const ssh of [
      async () => ({ status: 255, stderr: sensitive }),
      async () => ({ status: 0, stdout: JSON.stringify({ ok: false, result: sensitive }) }),
      async () => ({ status: 1, stdout: JSON.stringify({ ok: false, result: sensitive }) }),
      async () => { throw new Error(sensitive); },
    ]) {
      const answer = await answerWith(ssh);
      const text = JSON.stringify(answer);
      assert.match(text, /Operation timed out/);
      assert.doesNotMatch(text, privateDetails);
      assert.ok(answer.errors.every((e) => e.length <= 300));
    }
  }
});

test('healthy direct and outbox fallback readings keep their status and route, not a failure diagnosis', async () => {
  const status = { name: 'studio', state: 'healthy', at: Date.now(), can: { plug: true }, obs: { screen: 'desktop' } };
  assert.deepEqual(await answerWith(async () => reply(status)), { via: `ssh ${host}`, status });
  const gh = { get: async () => ({ body: { files: { 'studio.sitter.json': { content: JSON.stringify(status) } } } }) };
  const config = { ...mac, outbox: { gist: 'fixture' } };
  const fallback = await readSitterStatus(config, { deps: { secrets: {}, ssh: async () => ({ status: 255, stderr: timeout }), gh } });
  assert.deepEqual(fallback, { via: 'outbox (GitHub)', status });
  for (const content of [undefined, 'null', '[]', '{}', 'false', 'not JSON']) {
    const failed = await readSitterStatus(config, { deps: { secrets: {}, ssh: async () => ({ status: 255, stderr: timeout }),
      gh: { get: async () => ({ body: { files: content === undefined ? {} : { 'studio.sitter.json': { content } } } }) } },
    });
    assert.equal(failed.status, null);
    assert.equal(failed.reading.state, 'unknown');
    assert.equal(failed.errors.length, 2);
    assert.match(failed.errors[0], /Operation timed out/);
    assert.match(failed.errors[1], /^outbox \(GitHub\):/);
  }
});

test('outbox HTTP failures retain their distinct status without exposing the private request path', async () => {
  for (const status of [401, 403, 404, 429, 500, 502, 503]) {
    const config = { name: 'studio', outbox: { gist: 'synthetic-private-gist' } };
    const gh = gistClient({ token: 'synthetic-fixture-token',
      fetchFn: async () => new Response('synthetic non-JSON reply', { status }),
    });
    const answer = await readSitterStatus(config, { deps: { secrets: {}, gh } });
    assert.equal(answer.status, null);
    assert.equal(answer.via, null);
    assert.equal(answer.reading.state, 'unknown');
    assert.match(answer.errors.join('; '), new RegExp(`HTTP ${status}\\b`));
    assert.doesNotMatch(JSON.stringify(answer), /synthetic-private-gist|\/gists\//);
  }
});

test('LAN fallback keeps a healthy reading and identifies the failing fallback route without replaying actions', async () => {
  const key = path.join(process.env.TMPDIR, 'stand-in-key');
  fs.writeFileSync(key, 'synthetic placeholder, not a key');
  const config = { ...mac, kvm: { endpoints: [...mac.kvm.endpoints, { url: 'https://192.168.1.50', fallback: true }], ssh_key: key } };
  const status = { name: 'studio', state: 'healthy', at: Date.now() };
  const calls = [];
  let lanReply = reply(status);
  const run = (file, args) => {
    if (file === '/usr/bin/ssh-keygen') return { status: 0 };
    assert.equal(file, '/usr/bin/ssh');
    assert.match(args.at(-1), /sitter\.py do status$/);
    calls.push(args.at(-2));
    return args.at(-2) === `root@${host}` ? { status: 255, stderr: timeout } : lanReply;
  };
  const client = sitterClient(config, { deps: { secrets: {}, run } });
  assert.deepEqual(await client.status(), { status, via: 'ssh 192.168.1.50 (fallback)' });
  lanReply = { status: 0, stdout: '{"ok":false,"result":"status file is unreadable"}' };
  const failed = await client.status();
  assert.equal(failed.status, null);
  assert.match(failed.errors.join('; '), /ssh 192\.168\.1\.50 \(fallback\): status file is unreadable/);
  assert.deepEqual(calls, [`root@${host}`, 'root@192.168.1.50', `root@${host}`, 'root@192.168.1.50']);
});

const BIN = fileURLToPath(new URL('../bin/housesitter.mjs', import.meta.url));
const FIXTURE = new URL('./fixtures/sitter-status-cli.mjs', import.meta.url).href;

test('actual ls, status and do preserve failed SSH diagnoses without inventing sitter state or live actions', () => {
  const home = fs.mkdtempSync(path.join(process.env.TMPDIR, 'sitter-cli-'));
  const config = path.join(home, 'config.json');
  const run = (command, mode, flags = []) => spawnSync(process.execPath, ['--import', FIXTURE, BIN, command, 'studio', ...flags], {
    encoding: 'utf8', timeout: 30000,
    env: { ...process.env, HOME: home, HOUSESITTER_CONFIG: config, FIXTURE_STATUS_MODE: mode,
      SITTER_STATUS_FIXTURE_TOKEN: 'synthetic-fixture-token', NO_COLOR: '1' },
  });
  fs.writeFileSync(config, JSON.stringify({ macs: { studio: { kvm: { endpoints: [{ url: `https://${host}` }], admin_password: 'env:UNSET' } } } }));
  for (const [mode, reason] of [['timeout', /Operation timed out/], ['throw', /Connection reset by peer/],
    ['empty', /empty SSH reply/], ['failed', /status file is unreadable/], ['malformed', /invalid JSON reply/],
    ['private-diagnostic', /Connection reset by peer/]]) {
    const ls = run('ls', mode, ['--json']);
    assert.equal(ls.status, 0, ls.stderr || ls.stdout);
    assert.doesNotMatch(ls.stdout, privateDetails);
    const scr = JSON.parse(ls.stdout);
    assert.equal(scr.state.sitter, null);
    assert.equal(scr.state.sitter_read.state, 'unknown');
    assert.match(scr.state.sitter_read.errors.join('; '), reason);
    assert.equal(scr.state.via.sitter, null);
    assert.ok(scr.actions.some((a) => a.name === 'screenshot'), 'independent KVM readings still work');
    for (const name of ['unlock', 'want_desktop', 'power_on', 'power_cycle']) assert.equal(scr.actions.some((a) => a.name === name), false);
    for (const flags of [['--json'], ['--plain'], []]) {
      const st = run('status', mode, ['--local', ...flags]);
      assert.equal(st.status, 0, st.stderr || st.stdout);
      assert.match(st.stdout, reason);
      assert.doesNotMatch(st.stdout, privateDetails);
      if (flags.includes('--json')) assert.deepEqual(JSON.parse(st.stdout).sitter_read, scr.state.sitter_read);
    }
    const action = run('do', mode, ['unlock', '--json', '--why', 'synthetic regression']);
    assert.equal(action.status, 2, action.stderr || action.stdout);
    assert.equal(JSON.parse(action.stdout).code, 'action-unavailable');
    assert.match(action.stdout, reason);
    assert.doesNotMatch(action.stdout, privateDetails);
  }
  const healthy = run('ls', 'healthy', ['--json']);
  assert.equal(healthy.status, 0, healthy.stderr || healthy.stdout);
  const screen = JSON.parse(healthy.stdout);
  assert.equal(screen.state.sitter.state, 'filevault');
  assert.equal(screen.state.sitter.fresh, true);
  assert.equal(screen.state.via.sitter, `ssh ${host}`);
  assert.equal('sitter_read' in screen.state, false);
  assert.ok(screen.actions.some((a) => a.name === 'unlock'));

  fs.writeFileSync(config, JSON.stringify({ macs: { studio: { kvm: { endpoints: [] } } } }));
  const none = JSON.parse(run('ls', 'unconfigured', ['--json']).stdout);
  assert.equal(none.state.sitter, null);
  assert.equal(none.state.sitter_read.state, 'unconfigured');
  const status = run('status', 'unconfigured', ['--local', '--json']);
  assert.equal(status.status, 0, status.stderr || status.stdout);
  assert.deepEqual(JSON.parse(status.stdout).sitter_read, none.state.sitter_read);

  fs.writeFileSync(config, JSON.stringify({ macs: { studio: {
    outbox: { gist: 'synthetic-private-gist', token: 'env:SITTER_STATUS_FIXTURE_TOKEN' },
  } } }));
  for (const code of [401, 403, 404, 429, 500, 502, 503]) {
    for (const [command, flags, exit] of [['ls', [], 0], ['status', ['--local'], 0],
      ['do', ['unlock', '--why', 'synthetic regression'], 2]]) {
      const r = run(command, `outbox-${code}`, [...flags, '--json']);
      assert.equal(r.status, exit, r.stderr || r.stdout);
      assert.match(r.stdout, new RegExp(`HTTP ${code}\\b`));
      assert.doesNotMatch(r.stdout, privateDetails);
      if (command !== 'do') {
        const out = JSON.parse(r.stdout);
        assert.equal((out.state || out).sitter, null);
        assert.equal((out.state || out).sitter_read.state, 'unknown');
      }
    }
  }

  for (const [kvm, reason] of [[{ ...mac.kvm, ssh_key: 7 }, /configured SSH key must be a path/],
    [{ endpoints: [{ url: 'not a URL' }] }, /invalid KVM endpoint URL/],
    ...[0, false].map((ssh_key) => [{ ssh_key }, /configured SSH key must be a path/])]) {
    fs.writeFileSync(config, JSON.stringify({ macs: { studio: { kvm } } }));
    for (const [command, flags, exit] of [['ls', [], 0], ['status', ['--local'], 0],
      ['do', ['unlock', '--why', 'synthetic regression'], 2]]) {
      const r = run(command, 'timeout', [...flags, '--json']);
      assert.equal(r.status, exit, r.stderr || r.stdout);
      assert.match(r.stdout, reason);
      if (command !== 'do') {
        const out = JSON.parse(r.stdout);
        assert.equal((out.state || out).sitter, null);
        assert.equal((out.state || out).sitter_read.state, 'unknown');
      }
    }
    if (kvm.ssh_key === 7) {
      const independent = run('do', 'timeout', ['type', '{"text":"hello"}', '--why', 'synthetic regression', '--json']);
      assert.equal(independent.status, 0, independent.stderr || independent.stdout);
      assert.equal(JSON.parse(independent.stdout).ok, true);
    }
  }
});
