// Arrival day against a pretend KVM: every step, and where each secret goes.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_STANDING_OPS, loadKey, signMac } from '../src/peer-sign.mjs';
import https from 'node:https';
import { X509Certificate } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { needsWhy, parseCall } from '../src/cli-table.mjs';
import { adopt, defaultRefs, authorizeKey, fakeDeps, INSTALL_SITTER, STAMP_RELEASE, kvmAddress, newPassword, parseIfconfig, realDeps, TAILSCALE_ON } from '../src/adopt.mjs';
import { knownHostsPath, kvmHost, sshKeyPath } from '../src/sitter.mjs';

const run = async (opts = {}, extra = {}, flags = { notify: 'ntfy' }) => {
  const f = fakeDeps(opts);
  const lines = [];
  const x = { name: 'studio', mac: { name: 'studio', kvm: { endpoints: [] }, user_names: ['Ada'], ...extra }, refs: defaultRefs('studio'), address: null, dryRun: false, outbox: false, say: (t) => lines.push(t), deps: f.deps, ...flags };
  const results = await adopt(x);
  return { f, x, results, lines };
};

test('a new KVM: password set, API checked, sitter installed, secrets sealed on it, never in a command line', async () => {
  const { f, results } = await run({ apiClosed: false });
  assert.ok(results.every((r) => r.ok), JSON.stringify(results.filter((r) => !r.ok)));
  assert.equal(f.s.firstRun, 0, 'an open API needs no first-run page');
  assert.equal(f.world.st.otg.start_cdrom, false, 'virtual media off');
  assert.deepEqual(Object.keys(f.s.secretsOnKvm).sort(), ['kvmd', 'mac']);
  assert.equal(f.s.secretsOnKvm.mac, 'correct horse');
  for (const c of f.s.ssh) assert.ok(!c.includes('correct horse') && !c.includes(f.world.st.adminPassword), `secret in argv: ${c}`);
  assert.equal(f.s.saved.kvm.tls_sha256, f.world.pin);
  assert.equal(f.s.saved.mac_password, 'keychain:housesitter/studio-mac-password');
  assert.ok(f.s.files['/etc/init.d/S99housesitter'] != null, 'BusyBox init script installed');
  assert.match(f.s.files['/etc/kvmd/user/housesitter/release.json'], /"release":"\d/, 'so an older Mac never puts its own sitter back');
});

test('adoption stops before installing the sitter if its release cannot be recorded', async () => {
  const f = fakeDeps({ apiClosed: false });
  const ssh = f.deps.ssh;
  f.deps.ssh = (cmd, input) => cmd === STAMP_RELEASE ? { status: 1 } : ssh(cmd, input);
  const results = await adopt({ name: 'studio', mac: { name: 'studio', kvm: { endpoints: [] } }, refs: defaultRefs('studio'), address: '192.168.1.50', notify: 'ntfy', say: () => {}, deps: f.deps });
  assert.match(results.find((r) => r.id === 'sitter').detail, /could not record the KVM release/);
  assert.ok(!f.s.ssh.includes(INSTALL_SITTER));
});

test('a second adoption refuses a shared endpoint, certificate or password reference before any device write', async () => {
  const { world } = fakeDeps({ apiClosed: false });
  for (const [other, address, reason] of [
    [{ kvm: { endpoints: [{ url: 'https://kvm.example.invalid' }] } }, 'kvm.example.invalid', /address or certificate/],
    [{ kvm: { tls_sha256: world.pin } }, '192.168.1.50', /address or certificate/],
    [{ mac_password: defaultRefs('studio').mac }, '192.168.1.50', /password reference/],
    [{}, null, /automatic KVM discovery is disabled/],
  ]) {
    const { f, results } = await run({ apiClosed: false }, {}, { macs: { other }, address });
    assert.equal(results.length, 1);
    assert.equal(results[0].ok, false);
    assert.match(results[0].detail, reason);
    assert.equal(f.world.st.inited, false);
    assert.deepEqual(f.s.ssh, []);
    assert.deepEqual(f.s.saved, {});
    assert.deepEqual(f.s.secretsOnKvm, {});
  }
  const { f, results } = await run({ apiClosed: false }, {}, {
    macs: { other: { kvm: { endpoints: [{ url: 'https://other.example.invalid' }] } } },
    address: '192.168.1.50', notify: 'https://example.invalid/push',
  });
  assert.ok(results.every((r) => r.ok), JSON.stringify(results.filter((r) => !r.ok)));
  assert.equal(f.s.secretsOnKvm.mac, 'correct horse');
});

test('adopt with no address tries every saved one, and takes only the KVM that shows its pinned certificate', async () => {
  const pin = fakeDeps().world.pin, name = 'kvm.example.ts.net', lan = '192.168.1.50';
  const saved = { tls_sha256: pin, endpoints: [{ label: 'tailnet', url: `https://${name}` }, { label: 'LAN', url: `https://${lan}`, fallback: true }] };
  // `shows` is what answers at each address, by its certificate.
  const go = async (shows, { kvm = saved, macs } = {}) => {
    const asked = [];
    const { f, x, results } = await adoptWith((g) => {
      g.s.files[configPath] = '{}';
      g.s.saved = { kvm: structuredClone(kvm) };
      g.world.st.apiClosed = false;
      g.deps.candidates = () => assert.fail('looked around the network with an address saved');
      const { request } = g.deps;
      g.deps.request = async (r) => {
        const { hostname } = new URL(r.url);
        asked.push(hostname);
        if (!shows[hostname]) throw new Error('timed out');
        return { ...await request(r), fingerprint: shows[hostname] };
      };
    }, { notify: 'https://example.invalid/push', macs }, { kvm });
    return { f, x, asked: [...new Set(asked)], first: results[0] };
  };

  const away = await go({ [name]: pin }, { macs: { other: {} } });
  assert.equal(away.first.ok, true, away.first.detail);
  assert.deepEqual([away.asked, away.x.address], [[lan, name], name]);
  assert.ok(away.first.detail.endsWith(`; certificate ${pin}, which matches the saved one`), away.first.detail);
  assert.deepEqual(away.f.s.saved.kvm.endpoints, saved.endpoints, 'the saved addresses stay as they were');

  assert.deepEqual((await go({ [lan]: pin, [name]: pin })).asked, [lan], 'at home it stays on the home network');
  assert.equal((await go({ [lan]: 'AA:BB', [name]: pin })).x.address, name, "somebody else's KVM at the home address is passed over");

  const changed = await go({ [name]: 'AA:BB' });
  assert.equal(changed.first.ok, false);
  assert.match(changed.first.detail, /kvm\.example\.ts\.net did not show its pinned certificate/);
  assert.deepEqual([changed.x.address, changed.f.s.ssh, changed.f.s.saved], [undefined, [], { kvm: saved }]);

  assert.match((await go({ [lan]: 'AA:BB' })).first.detail, /the device at 192\.168\.1\.50 did not show .*, and kvm\.example\.ts\.net did not answer\. Away from home, check that Tailscale is on here/);
  assert.deepEqual((await go({ [name]: pin }, { kvm: { endpoints: saved.endpoints } })).asked, [lan], 'without a pin, only the usual address');
  assert.match((await go({ [lan]: pin }, { kvm: { endpoints: saved.endpoints } })).first.detail, /\(trusted on first use: /, 'nothing saved to match');
  assert.match((await go({})).first.detail, /no KVM answered \(2 candidates: 192\.168\.1\.50, kvm\.example\.ts\.net\)\. Away from home, check that Tailscale is on here\. At home,/);
});

test('the adopt command itself goes on to the tailnet address when the home one does not answer', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'adopt-cli-')), [key, crt] = ['k.pem', 'c.pem'].map((f) => path.join(dir, f));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  if (spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=kvm', '-keyout', key, '-out', crt], { encoding: 'utf8' }).status !== 0) return t.skip('no openssl here');
  const cert = fs.readFileSync(crt), pin = new X509Certificate(cert).fingerprint256;
  const kvm = https.createServer({ key: fs.readFileSync(key), cert }, (q, a) => a.end(JSON.stringify({ ok: true, result: { is_inited: true } })));
  await new Promise((ok) => kvm.listen(0, '127.0.0.1', ok));
  t.after(() => { kvm.closeAllConnections(); kvm.close(); });
  const there = `127.0.0.1:${kvm.address().port}`, config = path.join(dir, 'config.json');
  const discover = async (tls_sha256) => {
    fs.writeFileSync(config, JSON.stringify({ macs: { studio: { kvm: { tls_sha256, admin_password: 'keychain:housesitter/no-such-test-item', endpoints: [{ label: 'tailnet', url: `https://${there}` }, { label: 'LAN', url: 'https://127.0.0.1:1', fallback: true }] } } } }));
    const p = spawn(process.execPath, ['bin/housesitter.mjs', 'adopt', 'studio', '--dry-run', '--json'], { env: { ...process.env, HOME: dir, HOUSESITTER_CONFIG: config }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { err += d; });
    await new Promise((ok) => p.on('close', ok));
    assert.ok(out, err);
    return JSON.parse(out).results.find((r) => r.id === 'discover');
  };
  const found = await discover(pin);
  assert.ok(found.ok && found.detail.startsWith(`KVM at ${there} `), found.detail);
  const other = await discover('AA:BB');
  assert.equal(other.ok, false);
  assert.match(other.detail, /did not show its pinned certificate/);
});

test("a KVM whose firmware can't decode the picture borrows the programs from another KVM, or says to update it", async () => {
  const go = async (macs) => {
    const f = fakeDeps({ apiClosed: false });
    f.s.noDecoder = true;
    const results = await adopt({ name: 'studio', mac: { name: 'studio', kvm: { endpoints: [] }, user_names: ['Ada'] }, refs: defaultRefs('studio'), address: '192.168.1.50', macs, say: () => {}, deps: f.deps, notify: 'https://example.invalid/push' });
    return { f, r: results.find((x) => x.id === 'decoder') };
  };
  const kvm = (n) => ({ kvm: { endpoints: [{ url: `https://${n}.example.invalid` }] } });
  const lent = await go({ gone: kvm('gone'), mini: kvm('mini') });
  assert.equal(lent.r.ok, true, lent.r.detail);
  assert.match(lent.r.detail, /from mini's KVM/);
  assert.deepEqual(lent.f.s.asked, ['gone', 'mini']);
  const alone = await go({ gone: kvm('gone') });
  assert.equal(alone.r.ok, false);
  assert.match(alone.r.detail, /Update the KVM's firmware/);
});

test('a KVM with an NPU gets the clock reader; one without gets nothing extra', async () => {
  const comet = await run({ apiClosed: false });
  assert.equal(comet.f.s.files['npu/clock.rknn'], 'model npu/clock.rknn');
  assert.equal(comet.f.s.files['npu/lock-clock.rknn'], 'model npu/lock-clock.rknn');
  assert.match(comet.results.find((r) => r.detail?.includes('BusyBox')).detail, /reads the Mac's clock on the KVM's NPU/);
  const pikvm = await run({ apiClosed: false, comet: false });
  assert.equal(pikvm.f.s.files['npu/clock.rknn'], undefined);
  assert.ok(!pikvm.results.some((r) => r.detail?.includes('NPU')));
});

test('GL.iNet with its REST API shipped off: one first-run page, then the API is turned on over SSH', async () => {
  const { f, results } = await run({ apiClosed: true });
  assert.equal(f.s.firstRun, 1);
  assert.ok(results.find((r) => r.id === 'open-api').ok);
  assert.equal(f.world.st.apiClosed, false);
  assert.ok(results.every((r) => r.ok), JSON.stringify(results.filter((r) => !r.ok)));
});

for (const stored of [false, true]) test(`an unregistered key on a new API-closed KVM still uses first-run ${stored ? 'with' : 'without'} a stored admin password`, async () => {
  const f = fakeDeps({ apiClosed: true });
  const name = 'test', refs = defaultRefs(name);
  f.deps.hasAdminKey = () => true;
  if (stored) f.deps.secrets.set(refs.admin, 'preset');
  f.deps.secrets.set(refs.mac, 'local');
  const results = await adopt({ name, refs, mac: {}, deps: f.deps, notify: 'https://example.invalid/push', say: () => {} });
  assert.ok(results.every((r) => r.ok), JSON.stringify(results.filter((r) => !r.ok)));
  assert.equal(f.s.firstRun, 1);
  assert.equal(f.world.st.apiClosed, false);
  assert.equal(f.s.rootKeys.length, 1);
  assert.equal(f.s.saved.kvm.tls_sha256, f.world.pin);
  assert.equal(f.world.st.adminPassword, f.deps.secrets.get(refs.admin));
  if (stored) assert.equal(f.world.st.adminPassword, 'preset');
});

test('a failed password-route host check cannot open first-run on an unpinned KVM', async () => {
  const f = fakeDeps({ apiClosed: true });
  const name = 'test', refs = defaultRefs(name);
  f.deps.hasAdminKey = () => true;
  f.deps.secrets.set(refs.admin, 'preset');
  f.deps.sshPassword = async () => ({ status: 255, stderr: 'Host key verification failed.' });
  const results = await adopt({ name, refs, mac: {}, deps: f.deps, say: () => {} });
  assert.equal(results.at(-1).ok, false);
  assert.equal(f.s.firstRun, 0);
  assert.equal(f.world.st.inited, false);
  assert.deepEqual(f.s.rootKeys, []);
  assert.deepEqual(f.s.saved, {});
});

test('where it messages you: --notify ntfy makes a private topic, the sitter says hello once, and the start reports it', async () => {
  const { f, results } = await run({}, {}, { notify: 'ntfy', watchedBy: 'https://hc-ping.com/abc' });
  assert.match(f.s.saved.notify.url, /^https:\/\/ntfy\.sh\/housesitter-studio-[0-9a-f]{18}$/);
  assert.equal(f.s.saved.notify.kind, 'ntfy');
  assert.equal(f.s.saved.watched_by.url, 'https://hc-ping.com/abc');
  const cfg = JSON.parse(f.s.files['/etc/kvmd/user/housesitter/config.json']);
  assert.equal(cfg.notify.url, f.s.saved.notify.url);
  assert.equal(cfg.watched_by.url, 'https://hc-ping.com/abc');
  assert.equal(f.s.hello, 1);
  const old = await run({}, {}, { notify: 'ntfy', heartbeat: 'https://hc-ping.com/abc' });
  assert.equal(JSON.parse(old.f.s.files['/etc/kvmd/user/housesitter/config.json']).watched_by.url, 'https://hc-ping.com/abc', '--heartbeat, the 0.2 name, still works');
  assert.match(results.find((r) => r.id === 'start').detail, /it can notify;.*sent you a hello/);
});

test('nowhere to message you: adopt says so and how to fix it, and never claims it can notify', async () => {
  const { f, results } = await run({}, {}, {});
  const step = results.find((r) => r.id === 'notify');
  assert.equal(step.ok, false);
  assert.equal(step.decision, true);
  assert.match(step.detail, /--notify ntfy/);
  assert.doesNotMatch(results.find((r) => r.id === 'start').detail, /notify|hello/);
  assert.equal(f.s.hello, undefined);
});

test('a webhook that is not https is refused before anything is installed', async () => {
  const { results } = await run({}, {}, { notify: 'http://example.com/hook' });
  assert.equal(results.at(-1).id, 'notify');
  assert.equal(results.at(-1).ok, false);
});

test('no Mac password stored: adopt says how to store it and does not pretend', async () => {
  const f = fakeDeps();
  const r = await adopt({ name: 'studio', mac: { name: 'studio', kvm: {}, mac_password: 'keychain:nowhere' }, refs: defaultRefs('studio'), say: () => {}, deps: f.deps });
  const step = r.find((s) => s.id === 'mac-password');
  assert.equal(step.ok, false);
  assert.match(step.detail, /housesitter secret studio mac-password/);
});

test('dry run changes nothing', async () => {
  const f = fakeDeps();
  await adopt({ name: 'studio', mac: { name: 'studio', kvm: {} }, refs: defaultRefs('studio'), dryRun: true, say: () => {}, deps: f.deps });
  assert.equal(f.world.st.inited, false);
  assert.equal(f.s.ssh.length, 0);
});

test('passwords and network parsing', () => {
  const p = newPassword();
  assert.ok(p.length >= 20 && /[A-Z]/.test(p) && /[a-z]/.test(p) && /\d/.test(p) && /^[A-Za-z]/.test(p));
  const n = parseIfconfig('lo0: flags\n\tinet 127.0.0.1\nen0: flags\n\tether aa:bb:cc:dd:ee:ff\n\tinet 192.168.1.10 netmask\nutun3: flags\n\tinet 100.64.0.2\n');
  assert.deepEqual(n, { ips: ['192.168.1.10'], macs: ['aa:bb:cc:dd:ee:ff'] });
});

test('a fingerprint read on the KVM itself must match, or adopt stops before sending anything', async () => {
  const { results, f } = await run({}, {}, { notify: 'ntfy', expectFingerprint: 'AA:BB' });
  assert.equal(results.at(-1).id, 'discover');
  assert.equal(results.at(-1).ok, false);
  assert.equal(f.s.ssh.length, 0);
  const good = await run({}, {}, { notify: 'ntfy', expectFingerprint: (fakeDeps().world.pin) });
  assert.match(good.results[0].detail, /the one you read on the KVM itself/);
});

test('harden must succeed (GL cloud read back as off), or adopt stops', async () => {
  const f = fakeDeps();
  f.s.hardenFails = true;
  const x = { name: 'studio', mac: { name: 'studio', kvm: { endpoints: [] }, user_names: ['Ada'] }, refs: defaultRefs('studio'), say: () => {}, deps: f.deps, notify: 'ntfy' };
  const r = await adopt(x);
  assert.equal(r.at(-1).id, 'harden');
  assert.equal(r.at(-1).ok, false);
  assert.match(r.at(-1).detail, /not hardened/);
  assert.ok(r.findIndex((s) => s.id === 'tailnet') < r.findIndex((s) => s.id === 'harden'), 'the tailnet is joined before ingress can be narrowed to it');
});

test('with one stored key, a KVM joins the tailnet with nothing in its config; one that has joined keeps its name', async () => {
  const join = async (key, joined) => {
    const f = fakeDeps();
    if (key) f.deps.secrets.set('keychain:housesitter/tailnet-kvm', 'tskey-auth-x');
    if (joined) f.s.tailnet = { BackendState: 'Running', Self: { DNSName: 'comet-studio.example.ts.net.', Tags: ['tag:kvm'], TailscaleIPs: ['100.64.0.8'] } };
    const x = { name: 'studio', mac: { name: 'studio', kvm: { endpoints: [] }, user_names: ['Ada'] }, refs: defaultRefs('studio'), say: () => {}, deps: f.deps, notify: 'ntfy' };
    return { r: (await adopt(x)).find((s) => s.id === 'tailnet'), ups: f.s.ssh.filter((c) => c.startsWith('tailscale up')) };
  };
  const none = await join(false, false);
  assert.deepEqual([none.r.skipped, none.ups.length], [true, 0]);
  const fresh = await join(true, false);
  assert.match(fresh.r.detail, /on your phone: https:\/\/housesitter\.example\.ts\.net:8443/);
  assert.ok(fresh.ups.length === 1 && !fresh.ups[0].includes('tskey'));
  for (const key of [true, false]) {
    const there = await join(key, true);
    assert.match(there.r.detail, /^comet-studio\.example\.ts\.net/);
    assert.equal(there.ups.length, 0);
  }
});

const lan = '192.168.1.50', dns = 'studio.example.ts.net';
const hostKey = (byte) => `ssh-ed25519 ${Buffer.concat([Buffer.from('0000000b7373682d6564323535313900000020', 'hex'), Buffer.alloc(32, byte)]).toString('base64')}`;
const trusted = hostKey(1), other = hostKey(2);
const original = `# keep this\n192.168.1.51 ${other}\n${lan} ${trusted} LAN`;

function tailnetFixture({ pins = original, presented = trusted, host = dns, away = false } = {}) {
  const name = 'studio', home = fs.mkdtempSync(path.join(os.tmpdir(), 'adopt-'));
  const file = knownHostsPath(name, home);
  fs.mkdirSync(path.dirname(file));
  if (pins !== null) fs.writeFileSync(file, pins, { mode: 0o600 });
  const read = () => fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  const f = fakeDeps({ apiClosed: false });
  if (away) f.s.saved = { location: 'away', kvm: { endpoints: [{ url: `https://${dns}` }, { url: `https://${lan}`, fallback: true }] } };
  f.s.tailnet = { BackendState: 'Running', Self: { DNSName: `${host}.`, Tags: ['tag:kvm'] } };
  const probes = [];
  const run = (bin, args, opts) => {
    if (bin === '/usr/bin/ssh-keygen' && args[0] === '-F' && args.at(-1) === file) return spawnSync(bin, args, opts);
    assert.equal(bin, '/usr/bin/ssh');
    assert.deepEqual(args.slice(-2), [`root@${dns}`, 'true']);
    assert.equal(opts.input, '');
    for (const opt of ['StrictHostKeyChecking=yes', 'ControlPath=none', `UserKnownHostsFile=${file}`,
      'GlobalKnownHostsFile=/dev/null', 'VerifyHostKeyDNS=no', 'KnownHostsCommand=none', 'UpdateHostKeys=no']) assert.ok(args.includes(opt), opt);
    if (!args.includes('PubkeyAuthentication=no')) {
      for (const opt of ['BatchMode=yes', 'IdentityAgent=none', 'IdentitiesOnly=yes', sshKeyPath(name, home)]) assert.ok(args.includes(opt), opt);
    }
    const alias = args.find((a) => a.startsWith('HostKeyAlias='))?.split('=')[1];
    probes.push({ alias, pins: read() });
    if (!presented) return { status: null, stderr: 'timeout' };
    const ok = read()?.split('\n').some((l) => l.split(/\s+/).slice(0, 3).join(' ') === `${alias ?? dns} ${presented}`);
    return ok ? { status: 0 } : { status: 255, stderr: 'Host key verification failed.' };
  };
  const local = realDeps(name, { home, run });
  f.deps.bind = local.bind;
  f.deps.pinHost = local.pinHost;
  const go = () => adopt({ name, refs: defaultRefs(name), mac: structuredClone(f.s.saved), address: kvmAddress(f.s.saved) || lan, deps: f.deps, notify: 'ntfy', say: () => {} });
  const status = () => {
    const config = path.join(home, 'config.json');
    const mac = structuredClone(f.s.saved);
    mac.kvm.admin_password = 'env:FAKE_UNUSED';
    fs.writeFileSync(config, JSON.stringify({ macs: { [name]: mac } }));
    const r = spawnSync(process.execPath, ['--import', './test/fixtures/kvm-plugin-cli.mjs', 'bin/housesitter.mjs', 'status', name, '--local', '--json'], {
      cwd: path.join(import.meta.dirname, '..'), encoding: 'utf8',
      env: { ...process.env, HOME: home, HOUSESITTER_CONFIG: config, FAKE_HOST_KEY: presented, FAKE_PLUGIN: path.join(home, 'plugin') },
    });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  return { go, status, read, probes, saved: f.s.saved, local };
}

test('adopt verifies the tailnet name against the LAN pin before saving it, so strict status can confirm root', async () => {
  const f = tailnetFixture();
  const results = await f.go();
  assert.deepEqual(results.filter((r) => !r.ok), []);
  assert.equal(results.at(-1).id, 'next');
  assert.equal(kvmHost(f.saved), dns);
  const report = f.status();
  assert.equal(report.access[0].rootKey, 'yes', report.access[0].why);
  assert.equal(report.sitter_via, `ssh ${dns}`);
  assert.deepEqual(f.probes, [{ alias: lan, pins: original }]);
  assert.equal(f.read(), `${original}\n${dns} ${trusted}\n`);
  assert.deepEqual((await f.go()).filter((r) => !r.ok), []);
  assert.equal(f.read(), `${original}\n${dns} ${trusted}\n`);
  assert.deepEqual(f.saved.kvm.endpoints.map((e) => e.url), [`https://${dns}`, `https://${lan}`]);
});

test('adopt keeps the LAN endpoint and existing trust when the tailnet key cannot be proved', async () => {
  for (const opts of [{ presented: other }, { presented: null }, { pins: null }, { pins: `192.168.1.51 ${trusted}\n` },
    { pins: `${original}\n${dns} ${other}\n` }, { pins: `${original}\n${lan} ${other}\n` },
    { pins: `@revoked ${lan} ${trusted}\n` }, { host: `${dns}\nother` }]) {
    const f = tailnetFixture(opts);
    const before = f.read();
    const result = (await f.go()).at(-1);
    assert.equal(result.id, 'tailnet');
    assert.equal(result.ok, false, result.detail);
    assert.equal(result.stop, true);
    assert.match(result.detail, /housesitter adopt studio/);
    assert.equal(kvmHost(f.saved), lan);
    assert.equal(f.read(), before);
  }
});

test('away status never enrolls an unverified tailnet name before checking root', () => {
  for (const host of [dns, `${dns}.`]) {
    const f = tailnetFixture({ away: true, presented: other });
    f.saved.kvm.endpoints[0].url = `https://${host}`;
    const report = f.status();
    assert.equal(report.access[0].rootKey, 'unknown', host);
    assert.match(report.access[0].why, /Host key verification failed/);
    assert.equal(f.read(), original);
  }
});

test('re-adopting away refuses conflicting LAN and tailnet pins before using either one', async () => {
  const pins = `${original}\n${dns} ${other}\n`;
  const f = tailnetFixture({ away: true, pins, presented: other });
  const before = structuredClone(f.saved);
  const result = (await f.go()).at(-1);
  assert.equal(result.ok, false);
  assert.match(result.detail, /SSH host key/);
  assert.deepEqual(f.probes, []);
  assert.deepEqual(f.saved, before);
  assert.equal(f.read(), pins);
});

test('re-adopting away repairs an already saved name using the LAN pin without contacting the LAN', async () => {
  const f = tailnetFixture({ away: true });
  const results = await f.go();
  assert.deepEqual(results.filter((r) => !r.ok), []);
  assert.equal(results.at(-1).id, 'next');
  assert.deepEqual(f.probes, [{ alias: lan, pins: original }]);
  f.saved.kvm.endpoints[0].url = `https://${dns}.`;
  const report = f.status();
  assert.equal(report.access[0].rootKey, 'yes');
  assert.equal(report.sitter_via, `ssh ${dns}`);
});

test('neither SSH enrollment route trusts an unpinned tailnet name on first use', async () => {
  const f = tailnetFixture({ away: true, presented: other });
  const x = { address: dns, mac: f.saved, refs: defaultRefs('studio') };
  f.local.bind(x);
  assert.equal((await f.local.ssh('true')).status, 255);
  assert.equal((await f.local.sshPassword(x, 'true')).status, 255);
  assert.deepEqual(f.probes.map((p) => p.alias), [lan, lan]);
  assert.equal(f.read(), original);
});

test('location: away makes the sitter tailnet-only; anything but home or away is refused', async () => {
  const away = await run({}, {}, { notify: 'ntfy', location: 'away' });
  assert.equal(JSON.parse(away.f.s.files['/etc/kvmd/user/housesitter/config.json']).location, 'away');
  assert.equal(away.f.s.saved.location, 'away');
  const home = await run({}, {}, { notify: 'ntfy' });
  assert.equal(JSON.parse(home.f.s.files['/etc/kvmd/user/housesitter/config.json']).location, 'home');
  assert.equal(away.results.find((r) => r.id === 'harden').ok, false, 'away without a joined tailnet: harden refuses rather than lock you out');
  assert.match(away.results.find((r) => r.id === 'harden').detail, /hasn't joined a running tailnet/);
  const bad = await run({}, {}, { notify: 'ntfy', location: 'office' });
  assert.equal(bad.results.at(-1).ok, false);
});

const adoptWith = async (prep, flags = { notify: 'ntfy' }, extra = {}) => {
  const f = fakeDeps();
  prep?.(f);
  const x = { name: 'studio', mac: { name: 'studio', kvm: { endpoints: [] }, user_names: ['Ada'], ...extra }, refs: defaultRefs('studio'), say: () => {}, deps: f.deps, ...flags };
  if (Object.hasOwn(f.s.files, configPath)) {
    f.world.st.inited = true;
    f.world.st.adminPassword = 'fake-admin';
    f.deps.secrets.set(x.refs.admin, f.world.st.adminPassword);
  }
  return { f, x, results: await adopt(x) };
};
const configPath = '/etc/kvmd/user/housesitter/config.json';
const sitterConfig = (f) => JSON.parse(f.s.files[configPath]);

test('re-adopt keeps the probe and lock policy even when --this-mac replaces the addresses', async () => {
  const health = { host: '192.0.2.10', port: 7000 };
  const previous = { health, unlock_lock_screen: 'on_request', unlock: false, mac_ips: ['192.0.2.11'], dry_run: true };
  const { f, results } = await adoptWith((g) => { g.s.files[configPath] = JSON.stringify(previous); }, { macIfconfig: 'en0: flags\n  inet 192.0.2.12\n' });
  const cfg = sitterConfig(f);
  assert.deepEqual(cfg.health, health);
  assert.equal(cfg.unlock_lock_screen, 'on_request');
  assert.deepEqual(cfg.mac_ips, ['192.0.2.12']);
  assert.equal(cfg.dry_run, true);
  assert.equal(cfg.unlock, false);
  assert.equal(f.s.secretsOnKvm.mac, undefined);
  assert.ok(results.find((r) => r.id === 'start').ok);
});

test('explicit settings replace whole values, including false and clearing a probe; a fresh install stays locked', async () => {
  const previous = { health: { host: '192.0.2.10', port: 7000 }, unlock_lock_screen: 'on_request', location: 'away' };
  const prep = (g) => { g.s.files[configPath] = JSON.stringify(previous); };
  const { f } = await adoptWith(prep, { location: 'home' }, { unlock_lock_screen: false, health: null });
  assert.equal(sitterConfig(f).unlock_lock_screen, false);
  assert.equal(sitterConfig(f).health, null);
  assert.equal(sitterConfig(f).location, 'home');
  const health = { kind: 'json_age', url: 'https://example.invalid/beat' };
  const changed = await adoptWith(prep, {}, { health, unlock_lock_screen: true });
  assert.deepEqual(sitterConfig(changed.f).health, health);
  assert.equal(sitterConfig(changed.f).unlock_lock_screen, true);
  const fresh = sitterConfig((await adoptWith()).f);
  assert.equal(fresh.unlock_lock_screen, false);
  assert.equal(fresh.health, null);
  assert.equal(fresh.unlock, true);
});

test('a second login is off until the Mac\'s entry names one, stays through a re-adopt, and null turns it off', async () => {
  const set = (before, over) => adoptWith((g) => { if (before) g.s.files[configPath] = JSON.stringify(before); }, before ? {} : undefined, over).then(({ f }) => sitterConfig(f).second_login);
  assert.equal(await set(null, {}), undefined);
  assert.equal(await set(null, { second_login: 'ada' }), 'ada');
  assert.equal(await set({ second_login: 'ada' }, {}), 'ada');
  assert.equal(await set({ second_login: 'ada' }, { second_login: null }), null);
});

test('re-adopt keeps device-only settings without treating them as local credentials or authorization', async () => {
  const previous = {
    location: 'away', interval_sec: 30, kvmd_user: 'stale', power: { kind: 'fingerbot' },
    notify: { kind: 'webhook', url: 'https://example.invalid/notify' },
    watched_by: { url: 'https://example.invalid/check' }, outbox: { gist: 'out', inbox: 'in', poll_sec: 5, beat_min: 20 },
  };
  const { f, results } = await adoptWith((g) => { g.s.files[configPath] = JSON.stringify(previous); }, {});
  const cfg = sitterConfig(f);
  for (const key of ['location', 'interval_sec', 'power', 'notify', 'watched_by', 'outbox']) assert.deepEqual(cfg[key], previous[key], key);
  assert.equal(cfg.kvmd_user, 'admin');
  assert.equal(f.s.saved.notify, undefined);
  assert.equal(f.s.secretsOnKvm.outbox, undefined);
  assert.equal(results.find((r) => r.id === 'notify').ok, true);
  assert.equal(results.at(-1).id, 'harden');
  assert.match(results.at(-1).detail, /tailnet/);
});

test('a failed read, empty file or malformed sitter config stops re-adopt without replacing it', async () => {
  for (const text of ['', '{"private-value":', 'null', '[]', 'false', '{"health":"bad"}', '{"unlock_lock_screen":1}', '{"unlock":"false"}', '{}']) {
    const { f, results } = await adoptWith((g) => {
      g.s.files[configPath] = text;
      if (text === '{}') {
        g.s.rootKeys.push('existing');
        const ssh = g.deps.ssh;
        g.deps.ssh = (cmd, input) => cmd.includes(configPath) && input == null ? { status: 1, stdout: text, stderr: 'private-value' } : ssh(cmd, input);
      }
    });
    const failure = results.at(-1);
    assert.equal(failure.ok, false, text);
    assert.equal(failure.stop, true);
    assert.match(failure.detail, /config\.json/);
    assert.doesNotMatch(failure.detail, /private-value/);
    assert.equal(f.s.files[configPath], text);
    assert.deepEqual(f.s.secretsOnKvm, {});
  }
});

function assertRefused({ f, results }, text) {
  assert.equal(results.at(-1).ok, false);
  assert.equal(results.at(-1).stop, true);
  assert.deepEqual(f.s.files, { [configPath]: text });
  assert.deepEqual(f.s.secretsOnKvm, {});
  assert.deepEqual(f.s.rootKeys, []);
  assert.deepEqual(f.s.saved, {});
  assert.equal(f.s.firstRun, 0);
  assert.equal(f.world.st.otg.start_cdrom, true);
}

test('a different Mac or certificate stops re-adopt before changing the key, pin or device', async () => {
  for (const apiClosed of [true, false]) {
    const text = JSON.stringify({ name: 'other', unlock_lock_screen: true, outbox: { gist: 'out', inbox: 'in' } });
    const wrongMac = await adoptWith((g) => { g.world.st.apiClosed = apiClosed; g.s.files[configPath] = text; });
    assertRefused(wrongMac, text);
    assert.match(wrongMac.results.at(-1).detail, /different Mac/);
    const pin = fakeDeps().world.pin;
    const wrongPin = await adoptWith((g) => { g.world.st.apiClosed = apiClosed; g.s.files[configPath] = '{}'; }, { expectFingerprint: pin }, { kvm: { tls_sha256: 'AA:BB' } });
    assertRefused(wrongPin, '{}');
    assert.equal(wrongPin.results.at(-1).id, 'discover');
    assert.deepEqual(wrongPin.f.s.ssh, []);
  }
});

test('a trusted controller checks identity with its existing key before asking for any password', async () => {
  const text = '{"name":"other"}';
  const { f, results } = await adoptWith((g) => {
    g.s.rootKeys.push('existing');
    g.s.files[configPath] = text;
    g.deps.secrets.get = () => assert.fail('tried to load a password before checking the device');
    g.deps.sshPassword = () => assert.fail('tried password authentication');
  });
  assert.match(results.at(-1).detail, /different Mac/);
  assert.deepEqual(f.s.rootKeys, ['existing']);
  assert.deepEqual(f.s.saved, {});
  assert.deepEqual(f.s.files, { [configPath]: text });
  assert.deepEqual(f.s.secretsOnKvm, {});
});

test('an unregistered key can enroll after the password route verifies the sitter, with either API state', async () => {
  for (const apiClosed of [false, true]) {
    const prep = (text) => (g) => {
      g.world.st.apiClosed = apiClosed;
      g.deps.hasAdminKey = () => true;
      g.s.files[configPath] = text;
    };
    const { f, results } = await adoptWith(prep('{"unlock":false,"unlock_lock_screen":"on_request"}'));
    assert.ok(results.every((r) => r.ok), JSON.stringify(results.filter((r) => !r.ok)));
    assert.equal(f.s.rootKeys.length, 1);
    assert.equal(sitterConfig(f).unlock_lock_screen, 'on_request');
    assert.equal(f.s.secretsOnKvm.mac, undefined);
    const wrong = '{"name":"other"}';
    assertRefused(await adoptWith(prep(wrong)), wrong);
    const denied = await adoptWith((g) => {
      prep(wrong)(g);
      g.deps.sshPassword = async () => ({ status: 255, stderr: 'Permission denied' });
    });
    assertRefused(denied, wrong);
  }
});

test('a host verification failure or denied config read never falls back to password enrollment', async () => {
  for (const denied of ['host', 'config']) {
    const text = '{"unlock":false}';
    const result = await adoptWith((g) => {
      g.s.files[configPath] = text;
      g.deps.hasAdminKey = () => true;
      g.deps.ssh = async (cmd) => {
        if (denied === 'host') return { status: 255, stderr: 'Host key verification failed.' };
        return cmd.includes(configPath) ? { status: 255, stderr: 'Permission denied (publickey)' } : { status: 0 };
      };
      g.deps.sshPassword = () => assert.fail('tried password enrollment after refusing verification');
    });
    assertRefused(result, text);
    assert.doesNotMatch(result.results.at(-1).detail, /tried password enrollment/);
  }
});

test('an interrupted first adoption resumes with the local password and never replaces it on the next update', async () => {
  const name = 'test', refs = defaultRefs(name);
  for (const apiClosed of [false, true]) for (const missing of ['sitter', 'password']) {
    const f = fakeDeps({ apiClosed });
    const again = () => adopt({ name, refs, mac: structuredClone(f.s.saved), deps: f.deps, notify: 'https://example.invalid/push', say: () => {} });
    if (missing === 'sitter') f.deps.owner = () => { throw new Error('interrupted'); };
    if (missing !== 'password') f.deps.secrets.set(refs.mac, 'first');
    const first = await again();
    assert.equal(first.find((r) => !r.ok).id, missing === 'sitter' ? 'sitter' : 'mac-password');
    assert.equal(f.s.secretsOnKvm.mac, undefined);
    f.deps.owner = () => null;
    f.deps.secrets.set(refs.mac, 'first');
    const retried = await again();
    assert.ok(retried.every((r) => r.ok), JSON.stringify(retried.filter((r) => !r.ok)));
    assert.equal(f.s.secretsOnKvm.mac, 'first');
    f.deps.secrets.set(refs.mac, 'changed');
    assert.ok((await again()).every((r) => r.ok));
    assert.equal(f.s.secretsOnKvm.mac, 'first');
  }
});

test('an unreadable credential or failed presence check cannot authorize a retry', async () => {
  for (const failed of [false, true]) {
    const { f, results } = await adoptWith((g) => {
      g.s.files[configPath] = '{"unlock":true}';
      if (!failed) g.s.files['/etc/kvmd/user/housesitter/mac.cred'] = 'unreadable';
      g.deps.secrets.set('keychain:placeholder', 'replacement');
      const ssh = g.deps.ssh;
      g.deps.ssh = (cmd, input) => failed && cmd.includes('mac.cred') ? { status: 1 } : ssh(cmd, input);
    }, {}, { kvm: { tls_sha256: fakeDeps().world.pin }, mac_password: 'keychain:placeholder' });
    assert.equal(f.s.secretsOnKvm.mac, undefined);
    assert.equal(results.find((r) => r.id === 'mac-password').ok, !failed);
  }
});

test('a malformed local unlock setting cannot enable password delivery over a disabled sitter', async () => {
  const text = '{"unlock":false}';
  for (const unlock of [null, 'false', 1]) {
    const r = await adoptWith((g) => { g.s.files[configPath] = text; }, {}, { unlock });
    assertRefused(r, text);
    assert.match(r.results.at(-1).detail, /unlock/);
  }
});

test('only a local opt-in sends a new Mac password to an existing sitter', async () => {
  const prep = (g) => { g.s.files[configPath] = '{"unlock":true}'; g.s.secretsOnKvm.mac = 'already-sealed'; };
  const kept = await adoptWith(prep);
  assert.equal(kept.f.s.secretsOnKvm.mac, 'already-sealed');
  assert.equal(kept.f.s.saved.mac_password, undefined);
  assert.equal(sitterConfig(kept.f).unlock, true);
  const off = await adoptWith(prep, {}, { unlock: false });
  assert.equal(off.f.s.secretsOnKvm.mac, 'already-sealed');
  assert.equal(sitterConfig(off.f).unlock, false);
  const on = await adoptWith(prep, {}, { unlock: true });
  assert.equal(on.f.s.secretsOnKvm.mac, on.f.world.st.macPassword);
});

test('unsafe probe ports or intervals stop re-adopt before changes', async () => {
  for (const settings of [
    { health: { host: '192.0.2.1', port: 'invalid' } }, { health: { host: '192.0.2.1', port: 65536 } },
    { health: { kind: 'json_age', url: 'https://example.invalid/beat', max_age_min: 'bad' } },
    { interval_sec: null }, { interval_sec: 0 }, { outbox: { poll_sec: -1 } }, { outbox: { beat_min: 'bad' } }, { boot: { tick_sec: 'bad' } },
    { boot: { frame_every_sec: 'bad' } }, { boot: { armed_min: null } }, { rules: null }, { rules: { hung_min: -1 } },
  ]) {
    const text = JSON.stringify(settings);
    assertRefused(await adoptWith((g) => { g.s.files[configPath] = text; }), text);
  }
});

test('valid fractional boot timings and zero watchdog budgets survive re-adopt', async () => {
  const boot = { frame_every_sec: 0.5, armed_min: 15 }, rules = { filevault_min: 0, cycles_per_day: 0 };
  const { f, results } = await adoptWith((g) => { g.s.files[configPath] = JSON.stringify({ boot, rules, unlock: false }); });
  assert.ok(results.every((r) => r.ok));
  assert.deepEqual(sitterConfig(f).boot, boot);
  assert.deepEqual(sitterConfig(f).rules, rules);
});

test('without new addresses, a MAC-only list survives re-adopt', async () => {
  const mac_macs = ['02:00:00:00:00:01'];
  const { f } = await adoptWith((g) => { g.s.files[configPath] = JSON.stringify({ mac_macs }); });
  assert.deepEqual(sitterConfig(f).mac_macs, mac_macs);
  assert.deepEqual(sitterConfig(f).mac_ips, []);
});

test('a failed config write stops before sealing credentials or starting the sitter', async () => {
  const { f, results } = await adoptWith((g) => {
    const ssh = g.deps.ssh;
    g.deps.ssh = (cmd, input) => cmd.includes(configPath) && input != null ? { status: 1, stderr: 'write failed' } : ssh(cmd, input);
  });
  assert.equal(results.at(-1).id, 'sitter');
  assert.equal(results.at(-1).ok, false);
  assert.deepEqual(f.s.secretsOnKvm, {});
});

test('a re-adopt from another machine keeps the Mac addresses the sitter already has (fleet-tooling, 2026-11-09)', async () => {
  const { f, results } = await adoptWith((g) => {
    g.s.secretsOnKvm.mac = 'already-sealed';
    g.s.files[configPath] = JSON.stringify({ mac_ips: ['192.168.50.37'], mac_macs: ['aa:bb:cc:dd:ee:ff'] });
  });
  assert.ok(results.every((r) => r.ok), JSON.stringify(results.filter((r) => !r.ok)));
  assert.deepEqual(sitterConfig(f).mac_ips, ['192.168.50.37']);
  assert.deepEqual(sitterConfig(f).mac_macs, ['aa:bb:cc:dd:ee:ff']);
  assert.match(results.find((r) => r.id === 'sitter').detail, /192\.168\.50\.37 \(kept from its config\)/);
});

test('--this-mac addresses replace the old ones; a first adopt with none writes none', async () => {
  const fresh = await adoptWith();
  assert.deepEqual(sitterConfig(fresh.f).mac_ips, []);
  const ifc = 'en0: flags=8863<UP>\n\tether 11:22:33:44:55:66\n\tinet 192.168.50.99 netmask 0xffffff00 broadcast 192.168.50.255\n';
  const { f } = await adoptWith((g) => { g.s.files['/etc/kvmd/user/housesitter/config.json'] = JSON.stringify({ mac_ips: ['192.168.50.37'], mac_macs: [] }); }, { notify: 'ntfy', macIfconfig: ifc });
  assert.deepEqual(sitterConfig(f).mac_ips, parseIfconfig(ifc).ips);
});

test('--email: ntfy forwards each message to one address, from an account token sealed on the sitter', async () => {
  const { f, results } = await adoptWith((g) => g.deps.secrets.set('keychain:housesitter/studio-ntfy-token', 'tk_fake'), { notify: 'ntfy', email: 'ada@example.com' });
  assert.ok(results.every((r) => r.ok), JSON.stringify(results.filter((r) => !r.ok)));
  assert.equal(f.s.saved.notify.email, 'ada@example.com');
  assert.equal(sitterConfig(f).notify.email, 'ada@example.com');
  assert.equal(sitterConfig(f).notify.token, undefined, 'the keychain reference stays on this machine');
  assert.equal(f.s.secretsOnKvm.ntfy, 'tk_fake');
  assert.match(results.find((r) => r.id === 'notify').detail, /email to ada@example\.com \(at most 5 a day/);
  for (const c of f.s.ssh) assert.ok(!c.includes('tk_fake'), `token in argv: ${c}`);
});

test('--email without a token says how to get one; two addresses or a webhook are refused', async () => {
  const none = await adoptWith(null, { notify: 'ntfy', email: 'ada@example.com' });
  const step = none.results.find((r) => r.id === 'ntfy-token');
  assert.equal(step.ok, false);
  assert.match(step.detail, /verified ada@example\.com.*housesitter secret studio ntfy-token/);
  const two = await adoptWith(null, { notify: 'ntfy', email: 'a@example.com,b@example.com' });
  assert.match(two.results.at(-1).detail, /one address/);
  const hook = await adoptWith(null, { notify: 'https://example.com/hook', email: 'a@example.com' });
  assert.match(hook.results.at(-1).detail, /works through ntfy/);
});

test('adopt seals this Mac\'s peer key on the KVM with your standing authorization beside it, and the key never rides in argv', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-peerkey-'));
  const configFile = path.join(dir, 'config.json');
  fs.writeFileSync(configFile, JSON.stringify({ peer: { standing_auth: { by: 'Owner', on: '2026-11-20', ops: DEFAULT_STANDING_OPS, quote: 'kvm has standing auth' } } }));
  const f = fakeDeps({ apiClosed: false });
  const x = { name: 'studio', mac: { name: 'studio', kvm: { endpoints: [] }, user_names: ['Ada'] }, refs: defaultRefs('studio'), address: null, dryRun: false, outbox: false, say: () => {}, deps: f.deps, notify: 'ntfy', configFile };
  const results = await adopt(x);
  const r = results.find((e) => e.id === 'peer-key');
  assert.ok(r?.ok, JSON.stringify(r));
  assert.match(r.detail, /root-key, seal-secret and signin are authorized/);
  const k = loadKey(dir);
  assert.equal(fs.statSync(path.join(dir, 'peer-key.json')).mode & 0o777, 0o600);
  for (const c of f.s.ssh) assert.ok(!c.includes(k.key), 'the key is on stdin, never in a command line');
  assert.ok(f.s.ssh.some((c) => c.endsWith('sitter.py peer-trust add')));
  // Older two-op standing authorizations continue to format and push cleanly.
  fs.writeFileSync(configFile, JSON.stringify({ peer: { standing_auth: { by: 'Owner', on: '2026-11-20', ops: ['root-key', 'seal-secret'], quote: 'legacy auth' } } }));
  const legacy = (await adopt(x)).find((e) => e.id === 'peer-key');
  assert.ok(legacy?.ok, JSON.stringify(legacy));
  assert.match(legacy.detail, /root-key and seal-secret are authorized/);
});

test('peer signatures match the shared vectors', async () => {
  const v = JSON.parse(fs.readFileSync(new URL('../spec/peer-sign-cases.json', import.meta.url), 'utf8'));
  for (const c of v.cases) assert.equal(signMac(v.key, c.msg), c.mac, c.name);
  assert.throws(() => signMac(v.key, { ...v.cases[0].msg, from: 'a\nb' }), /newline/);
});

test('BusyBox adopt installs cron self-heal beside S99housesitter, preserves unrelated crontab lines, and is idempotent (#47)', async () => {
  const existing = [
    '* * * * * /userdata/ouro/bin/boot-start.sh',
    '7 * * * * /userdata/ouro/bin/publish-agent-status.py',
  ];
  const { f, results } = await adoptWith((g) => { g.s.crontab = [...existing]; });
  assert.ok(results.every((r) => r.ok), JSON.stringify(results.filter((r) => !r.ok)));
  const sitter = results.find((r) => r.id === 'sitter');
  assert.match(sitter.detail, /BusyBox init script and cron self-heal/);
  assert.ok(f.s.ssh.some((c) => c.includes('sitter.py cron-heal install')));
  assert.ok(f.s.ssh.some((c) => c.includes('HOUSESITTER_START_SOURCE=adopt /etc/init.d/S99housesitter restart')));
  assert.equal(f.s.crontab.length, 3);
  assert.deepEqual(f.s.crontab.slice(0, 2), existing);
  assert.match(f.s.crontab[2], /S99housesitter status.*HOUSESITTER_START_SOURCE=cron \/etc\/init\.d\/S99housesitter start.*# housesitter-boot-heal/);

  // Re-adopting the same KVM does not duplicate the cron line or disturb other entries.
  const again = await adopt({ name: 'studio', mac: { name: 'studio', kvm: { endpoints: [] }, user_names: ['Ada'] }, refs: defaultRefs('studio'), say: () => {}, deps: f.deps, notify: 'ntfy' });
  assert.ok(again.every((r) => r.ok));
  assert.equal(f.s.crontab.length, 3);
  assert.equal(f.s.crontab.filter((l) => l.includes('# housesitter-boot-heal')).length, 1);
  assert.deepEqual(f.s.crontab.slice(0, 2), existing);
});

test('systemd adopt does not install BusyBox cron self-heal; missing or failing crontab on BusyBox warns without crashing (#47)', async () => {
  const sys = await adoptWith((g) => { g.s.init = 'systemd'; });
  assert.ok(sys.results.every((r) => r.ok));
  assert.match(sys.results.find((r) => r.id === 'sitter').detail, /^systemd unit/);
  assert.ok(!sys.f.s.ssh.some((c) => c.includes('cron-heal')), 'systemd KVMs skip BusyBox cron-heal');
  assert.deepEqual(sys.f.s.crontab, []);

  const noCron = await adoptWith((g) => { g.s.cronAvailable = false; });
  assert.ok(noCron.results.every((r) => r.ok), 'missing crontab is non-fatal');
  assert.match(noCron.results.find((r) => r.id === 'sitter').detail, /no crontab on this KVM: cron self-heal skipped/);

  const badCron = await adoptWith((g) => { g.s.cronFail = 'crontab write failed: read-only'; });
  assert.ok(badCron.results.every((r) => r.ok), 'failing crontab warns rather than aborting adopt');
  assert.match(badCron.results.find((r) => r.id === 'sitter').detail, /cron self-heal NOT installed: crontab write failed: read-only/);

  // Dry run on an already-inited KVM mentions BusyBox cron self-heal without sending SSH commands.
  const dry = fakeDeps({ apiClosed: false });
  dry.world.st.inited = true;
  dry.world.st.adminPassword = 'pw';
  dry.deps.secrets.set('keychain:housesitter/studio-kvm-admin', 'pw');
  const dryRes = await adopt({ name: 'studio', mac: { name: 'studio', kvm: {} }, refs: defaultRefs('studio'), dryRun: true, notify: 'ntfy', say: () => {}, deps: dry.deps });
  assert.match(dryRes.find((r) => r.id === 'sitter').detail, /BusyBox init with cron self-heal/);
  assert.equal(dry.s.ssh.length, 0);
});

test('an update tells the agent, not a person: only a first adoption or a new address sends a hello', async () => {
  const { f, x } = await run({}, {}, { notify: 'ntfy' });
  assert.equal(f.s.hello, 1);
  const again = { ...x, mac: { ...x.mac, ...f.s.saved }, notify: undefined };
  await adopt(again);
  assert.equal(f.s.hello, 1);
  assert.match(f.s.told[0], /updated the sitter on studio's KVM/);
  await adopt({ ...again, mac: { ...again.mac, notify: { ...again.mac.notify, url: 'https://ntfy.sh/elsewhere' } } });
  assert.equal(f.s.hello, 2);
});

test('an update keeps the sitter and settings it replaces, and running it again keeps that copy', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sitter-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const read = (n) => fs.readFileSync(path.join(dir, n), 'utf8');
  const install = (text) => assert.equal(spawnSync('/bin/sh', ['-c', INSTALL_SITTER.replaceAll('/etc/kvmd/user/housesitter', dir)], { input: text, encoding: 'utf8' }).status, 0);
  install('one');
  assert.deepEqual(fs.readdirSync(dir), ['sitter.py']);
  fs.writeFileSync(path.join(dir, 'config.json'), '{"a":1}');
  install('two'); fs.writeFileSync(path.join(dir, 'config.json'), '{"a":2}'); install('two');
  assert.deepEqual([read('sitter.py'), read('sitter.py.previous'), read('config.json.previous')], ['two', 'one', '{"a":1}']);
});

const kvmConfig = (f) => JSON.parse(Object.entries(f.s.files).find(([k]) => k.endsWith('/config.json'))[1]);

test('run again, adopt says a try is armed or the password is proven, never to arm it again; a missing picture waits for HDMI', async () => {
  const f = fakeDeps({ apiClosed: false });
  const go = () => adopt({ name: 'studio', mac: { name: 'studio', kvm: { endpoints: [] }, ...f.s.saved }, refs: defaultRefs('studio'), say: () => {}, deps: f.deps, notify: 'ntfy' });
  await go();
  for (const [trust, says] of [['trial', /already armed.*learn-prompt/], ['verified', /already proven/]]) {
    f.s.gate = { trust };
    const { detail } = (await go()).at(-1);
    assert.match(detail, says);
    assert.doesNotMatch(detail, /--trial/);
  }
  f.world.st.video = false;
  assert.match((await go()).at(-1).detail, /^waiting for a Mac. Once its HDMI is plugged/);
  f.world.st.keyboard = false;
  await go();
  assert.equal('awaiting_mac' in kvmConfig(f), false, 'a Mac it already watched is off, not awaited');
});

test('with no Mac plugged in, the KVM is made ready and only the cables wait', async () => {
  const f = fakeDeps({ apiClosed: false });
  Object.assign(f.world.st, { keyboard: false, video: false });
  const x = { name: 'studio', mac: { name: 'studio', kvm: { endpoints: [] } }, refs: defaultRefs('studio'), say: () => {}, deps: f.deps, notify: 'ntfy' };
  const results = await adopt(x);
  assert.deepEqual(results.filter((r) => !r.ok).map((r) => [r.id, r.decision]), [['keyboard', true], ['video', true], ['next', true]]);
  assert.equal(results.find((r) => r.id === 'eyes').skipped, true);
  assert.equal(kvmConfig(f).awaiting_mac, true, 'the sitter stays quiet until the Mac is there');
  assert.equal(f.s.secretsOnKvm.mac, 'correct horse');
  assert.match(results.at(-1).detail, /run housesitter adopt studio again/);
  assert.doesNotMatch(results.at(-1).detail, /restart|--trial/, 'nothing to restart yet');
  Object.assign(f.world.st, { keyboard: true, video: true });
  const again = await adopt({ ...x, mac: { ...x.mac, ...f.s.saved } });
  assert.ok(again.every((r) => r.ok), JSON.stringify(again.filter((r) => !r.ok)));
  assert.equal('awaiting_mac' in kvmConfig(f), false);
  const printed = [...again.at(-1).detail.matchAll(/housesitter ((?:set-up|unlock) studio .*?--why "[^"]*")/g)].map((m) => m[1]);
  assert.deepEqual(printed.map((c) => c.split(' ')[0]), ['set-up', 'unlock']);
  for (const c of printed) assert.equal(needsWhy(parseCall(c.match(/"[^"]*"|\S+/g).map((w) => w.replaceAll('"', '')))), false, `runs as printed: ${c}`);
});

test('a picture with no keyboard is a cable to move: the picture is still checked', async () => {
  const f = fakeDeps({ apiClosed: false });
  f.world.st.keyboard = false;
  const results = await adopt({ name: 'studio', mac: { name: 'studio', kvm: { endpoints: [] } }, refs: defaultRefs('studio'), say: () => {}, deps: f.deps, notify: 'ntfy' });
  assert.deepEqual(results.filter((r) => !r.ok).map((r) => r.id), ['keyboard', 'next']);
  assert.match(results.find((r) => r.id === 'start').detail, /eyes: frames decoded/);
});

test('adopt is run again over the tailnet once the KVM is away, and keeps its addresses as they are', async () => {
  const lan = { label: 'LAN', url: 'https://192.168.1.50', fallback: true }, net = { label: 'tailnet', url: 'https://kvm-studio.example.ts.net' };
  assert.equal(kvmAddress({ kvm: { endpoints: [net, lan] } }), '192.168.1.50');
  assert.equal(kvmAddress({ kvm: { endpoints: [net, lan] }, location: 'away' }), 'kvm-studio.example.ts.net');
  assert.equal(kvmAddress({ kvm: { endpoints: [lan] }, location: 'away' }), '192.168.1.50');
  assert.equal(kvmAddress({ kvm: { endpoints: [] } }), null);
  const f = fakeDeps({ apiClosed: false });
  f.s.saved = { kvm: { endpoints: [net, lan] } };
  await adopt({ name: 'studio', mac: { name: 'studio', kvm: { endpoints: [net, lan] } }, address: 'kvm-studio.example.ts.net', refs: defaultRefs('studio'), say: () => {}, deps: f.deps, notify: 'ntfy' });
  assert.deepEqual(f.s.saved.kvm.endpoints, [net, lan]);
});

test("a firmware without the ssh_key call gets our key over SSH with the admin password; any other refusal doesn't", async () => {
  const add = async (status, ssh = 0) => {
    const sent = [];
    const deps = { ...realDeps('studio', { secrets: { get: () => 'pw' } }), sshPublicKey: () => 'ecdsa-sha2-nistp256 AAAAfake housesitter studio', request: async () => ({ status, body: Buffer.from('{}') }), sshPassword: async (_, cmd, input) => { sent.push([cmd, input]); return { status: ssh, stdout: '', stderr: 'Permission denied (password)' }; } };
    return { r: await deps.addKey({ address: '192.168.1.50', refs: defaultRefs('studio'), deps }), sent };
  };
  const old = await add(404);
  assert.deepEqual([old.r.ok, old.sent], [true, [[authorizeKey('ecdsa-sha2-nistp256 AAAAfake housesitter studio'), 'ecdsa-sha2-nistp256 AAAAfake housesitter studio\n']]]);
  assert.equal(old.r.added, 'over SSH with the admin password');
  assert.equal((await add(200)).r.added, "through the KVM's API");
  assert.match((await add(404, 255)).r.detail, /HTTP 404.*over SSH.*Permission denied.*PiKVM/);
  const refused = await add(403);
  assert.deepEqual([refused.r.ok, refused.sent.length], [false, 0]);
});

test('adopt says when it added its SSH key and turned Tailscale on, and says neither when it changed neither', async () => {
  for (const [apiClosed, step] of [[false, 'sitter'], [true, 'open-api']]) {
    const f = fakeDeps({ apiClosed });
    f.s.tailscaleOff = true;
    f.deps.secrets.set('keychain:housesitter/tailnet-kvm', 'tskey-auth-x');
    const run = async () => {
      const results = await adopt({ name: 'studio', mac: { name: 'studio', kvm: { endpoints: [] }, ...f.s.saved }, refs: defaultRefs('studio'), say: () => {}, deps: f.deps, notify: 'ntfy' });
      return ['open-api', 'sitter', 'tailnet'].filter((id) => /added this Mac's SSH key|turned it on/.test(results.find((r) => r.id === id).detail));
    };
    assert.deepEqual(await run(), [step, 'tailnet']);
    assert.deepEqual(await run(), []);
  }
});

test('Tailscale that the firmware ships off is turned on before the KVM joins, and left alone when nothing is to join', async () => {
  const go = async (key) => {
    const f = fakeDeps({ apiClosed: false });
    f.s.tailscaleOff = true;
    if (key) f.deps.secrets.set('keychain:housesitter/tailnet-kvm', 'tskey-auth-x');
    const results = await adopt({ name: 'studio', mac: { name: 'studio', kvm: { endpoints: [] } }, refs: defaultRefs('studio'), say: () => {}, deps: f.deps, notify: 'ntfy' });
    return { r: results.find((s) => s.id === 'tailnet'), off: f.s.tailscaleOff };
  };
  const on = await go(true);
  assert.deepEqual([on.r.ok, on.off], [true, false]);
  assert.match(on.r.detail, /^Tailscale was off on the KVM: turned it on; housesitter/);
  const none = await go(false);
  assert.deepEqual([none.r.skipped, none.off], [true, true]);
});

test("turning Tailscale on keeps the file's other settings, and says when the KVM has no such switch", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tailscale-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'kvmd/user/tailscale.json');
  const go = () => spawnSync('/bin/sh', ['-c', TAILSCALE_ON.replaceAll('/etc/', `${dir}/`)], { encoding: 'utf8' });
  assert.equal(go().status, 44);
  fs.mkdirSync(path.join(dir, 'init.d'));
  fs.writeFileSync(path.join(dir, 'init.d/S99tailscale'), `#!/bin/sh\necho "$1" > '${dir}/started'\n`, { mode: 0o755 });
  assert.equal(go().status, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { enable: true });
  fs.writeFileSync(file, '{"enable": false, "port": 41641}', { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  assert.equal(go().status, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { enable: true, port: 41641 });
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(path.join(dir, 'started'), 'utf8'), 'start\n');
  fs.rmSync(path.join(dir, 'started'));
  fs.writeFileSync(file, 'not json');
  assert.notEqual(go().status, 0);
  assert.equal(fs.readFileSync(file, 'utf8'), 'not json', 'a file it cannot read is left as it is');
  assert.ok(!fs.existsSync(path.join(dir, 'started')));
});
