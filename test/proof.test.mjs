// `housesitter proof` KVM log capture (syslog.log, kvmd-access.log, timeline.json kvm_log), with fakes.
import './setup.mjs';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { KVM_ACCESS_COMMAND, KVM_LOG_UNFILTERED_NOTE, captureKvmLog, extractKvmdAccess, recordProof } from '../src/proof.mjs';

const scratchRoot = path.join(fileURLToPath(new URL('..', import.meta.url)), '.scratch');
fs.mkdirSync(scratchRoot, { recursive: true });
const scratch = fs.mkdtempSync(path.join(scratchRoot, 'proof-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));

const makeDir = (tag) => fs.mkdtempSync(path.join(scratch, `${tag}-`));

const SAMPLE_LOG = [
  'Nov  9 21:25:53 kvm daemon.info kvmd: kvmd.apps.kvmd.info.system INFO --- started',
  'Nov  9 21:26:01 kvm daemon.info kvmd: aiohttp.access INFO --- 192.0.2.10 [09/Nov/2026:21:26:01 +0000] "GET /api/info HTTP/1.1" 200 412',
  'Nov  9 21:26:05 kvm authpriv.info dropbear[101]: Child connection from 198.51.100.7:54321',
  'Nov  9 21:26:12 kvm daemon.info kvmd: aiohttp.access INFO --- 192.0.2.10 [09/Nov/2026:21:26:12 +0000] "POST /api/hid/print HTTP/1.1" 200 45',
  'Nov  9 21:26:19 kvm daemon.info aiohttp.access INFO --- not from kvmd',
  '',
].join('\n');

const EXPECTED_ACCESS = [
  'Nov  9 21:26:01 kvm daemon.info kvmd: aiohttp.access INFO --- 192.0.2.10 [09/Nov/2026:21:26:01 +0000] "GET /api/info HTTP/1.1" 200 412',
  'Nov  9 21:26:12 kvm daemon.info kvmd: aiohttp.access INFO --- 192.0.2.10 [09/Nov/2026:21:26:12 +0000] "POST /api/hid/print HTTP/1.1" 200 45',
  '',
].join('\n');

test('captureKvmLog: writes verbatim syslog.log, exact aiohttp.access extract, and kvm_log metadata', async () => {
  const dir = makeDir('happy');
  const cmds = [];
  const ssh = async (cmd) => { cmds.push(cmd); return { status: 0, stdout: SAMPLE_LOG, stderr: '' }; };

  const meta = await captureKvmLog(dir, ssh);

  assert.deepEqual(cmds, ['logread']);
  assert.deepEqual(meta, {
    unfiltered: KVM_LOG_UNFILTERED_NOTE,
    access: 'kvmd-access.log',
    command: KVM_ACCESS_COMMAND,
  });
  assert.equal(fs.readFileSync(path.join(dir, 'syslog.log'), 'utf8'), SAMPLE_LOG);
  assert.equal(fs.readFileSync(path.join(dir, 'kvmd-access.log'), 'utf8'), EXPECTED_ACCESS);
  // Matches the exact grep command recorded beside it in timeline.json.
  const grepped = spawnSync('grep', ['kvmd: aiohttp.access', path.join(dir, 'syslog.log')], { encoding: 'utf8' });
  assert.equal(grepped.status, 0);
  assert.equal(fs.readFileSync(path.join(dir, 'kvmd-access.log'), 'utf8'), grepped.stdout);
});

test('captureKvmLog: syslog with no kvmd: aiohttp.access lines writes empty kvmd-access.log', async () => {
  const dir = makeDir('no-access');
  const raw = 'Nov  9 21:25:53 kvm daemon.info kvmd: started\nNov  9 21:25:54 kvm daemon.info ntpd: synced\n';
  const meta = await captureKvmLog(dir, async () => ({ status: 0, stdout: raw, stderr: '' }));

  assert.equal(meta?.access, 'kvmd-access.log');
  assert.equal(fs.readFileSync(path.join(dir, 'syslog.log'), 'utf8'), raw);
  assert.equal(fs.readFileSync(path.join(dir, 'kvmd-access.log'), 'utf8'), '');
  assert.equal(extractKvmdAccess(raw), '');
  const grepped = spawnSync('grep', ['kvmd: aiohttp.access', path.join(dir, 'syslog.log')], { encoding: 'utf8' });
  assert.equal(grepped.status, 1);
  assert.equal(fs.readFileSync(path.join(dir, 'kvmd-access.log'), 'utf8'), grepped.stdout);
});

test('captureKvmLog: empty stdout, non-zero exit, or SSH error writes neither file and returns null', async () => {
  const cases = [
    ['empty', async () => ({ status: 0, stdout: '', stderr: '' })],
    ['nonzero', async () => ({ status: 127, stdout: 'logread: not found\n', stderr: 'sh: logread: not found' })],
    ['reject', async () => { throw new Error('ssh timed out'); }],
  ];
  for (const [label, ssh] of cases) {
    const dir = makeDir(label);
    const meta = await captureKvmLog(dir, ssh);
    assert.equal(meta, null, label);
    assert.equal(fs.existsSync(path.join(dir, 'syslog.log')), false, `${label}: syslog.log`);
    assert.equal(fs.existsSync(path.join(dir, 'kvmd-access.log')), false, `${label}: kvmd-access.log`);
  }
});

test('recordProof: writes syslog.log, kvmd-access.log, and timeline.json kvm_log alongside frames', async () => {
  const dir = makeDir('record-ok');
  let clock = Date.parse('2026-11-09T22:10:00Z');
  const states = [
    { state: 'filevault', obs: { screen: 'login' }, actions: [{ kind: 'unlock', result: 'typed' }] },
    { state: 'healthy', obs: { screen: 'desktop' } },
    { state: 'healthy', obs: { screen: 'desktop' } },
  ];
  let frameIdx = 0;
  let statusIdx = 0;
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64');
  const ssh = async (cmd) => {
    if (cmd === 'logread') return { status: 0, stdout: SAMPLE_LOG, stderr: '' };
    const fr = frameIdx++ === 0 ? { reads_as: 'prompt_like', hdmi: '1920x1080', jpeg } : { reads_as: 'desktop', hdmi: '1920x1080', withheld: true };
    return { status: 0, stdout: `${JSON.stringify(fr)}\n`, stderr: '' };
  };
  const sit = {
    routes: [{ via: 'ssh 192.0.2.1' }],
    status: async () => ({ status: states[Math.min(statusIdx++, states.length - 1)] }),
  };
  const lines = [];

  const rc = await recordProof({
    mac: { name: 'mini' },
    dir,
    version: '0.6.84',
    minutes: 5,
    every: 31,
    sit,
    ssh,
    onSitter: (a) => `python3 sitter.py ${a}`,
    say: (l) => lines.push(l),
    now: () => clock,
    sleep: async (ms) => { clock += ms; },
  });

  assert.equal(rc, 0);
  assert.equal(fs.existsSync(path.join(dir, 'frame-0001.jpg')), true);
  assert.equal(fs.readFileSync(path.join(dir, 'syslog.log'), 'utf8'), SAMPLE_LOG);
  assert.equal(fs.readFileSync(path.join(dir, 'kvmd-access.log'), 'utf8'), EXPECTED_ACCESS);
  const tl = JSON.parse(fs.readFileSync(path.join(dir, 'timeline.json'), 'utf8'));
  assert.equal(tl.mac, 'mini');
  assert.equal(tl.recorded_by, 'housesitter 0.6.84');
  assert.deepEqual(tl.kvm_log, {
    unfiltered: KVM_LOG_UNFILTERED_NOTE,
    access: 'kvmd-access.log',
    command: KVM_ACCESS_COMMAND,
  });
  assert.equal(tl.timeline.length, 3);
  assert.match(lines.at(-1), /syslog\.log, which holds addresses, and kvmd-access\.log from it/);
});

test('recordProof: sets timeline.json kvm_log to null when logread fails and refuses without an SSH route', async () => {
  const dir = makeDir('record-nolog');
  let clock = Date.parse('2026-11-09T22:10:00Z');
  const lines = [];
  const rc = await recordProof({
    mac: { name: 'mini' },
    dir,
    version: '0.6.84',
    minutes: 0.05,
    every: 5,
    sit: { routes: [{ via: 'ssh 192.0.2.1' }], status: async () => ({ status: { state: 'healthy' } }) },
    ssh: async (cmd) => (cmd === 'logread' ? { status: 1, stdout: '', stderr: 'fail' } : { status: 0, stdout: '{"reads_as":"desktop","withheld":true}\n', stderr: '' }),
    onSitter: (a) => `python3 sitter.py ${a}`,
    say: (l) => lines.push(l),
    now: () => clock,
    sleep: async (ms) => { clock += ms; },
  });

  assert.equal(rc, 1);
  const tl = JSON.parse(fs.readFileSync(path.join(dir, 'timeline.json'), 'utf8'));
  assert.equal(tl.kvm_log, null);
  assert.equal(fs.existsSync(path.join(dir, 'syslog.log')), false);
  assert.equal(fs.existsSync(path.join(dir, 'kvmd-access.log')), false);
  assert.doesNotMatch(lines.at(-1), /syslog\.log/);

  await assert.rejects(
    recordProof({
      mac: { name: 'mini' },
      dir: makeDir('no-ssh'),
      version: '0.6.84',
      sit: { routes: [{ via: 'outbox (GitHub)' }] },
      ssh: async () => ({ status: 0, stdout: '' }),
      onSitter: (a) => a,
    }),
    (e) => e.code === 'action-unavailable' && /no SSH route/.test(e.message),
  );
});
