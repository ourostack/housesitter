import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { adopt, defaultRefs, fakeDeps } from '../src/adopt.mjs';
import { pluginItem, readKvmPlugin, updateKvmPlugin } from '../src/kvm-plugin.mjs';

const destination = '/userdata/ouro/home/.ouro-cli/plugins/housesitter';
const bundle = path.join(import.meta.dirname, '../plugins/housesitter');
const manifest = '.claude-plugin/plugin.json';
const release = JSON.parse(fs.readFileSync(path.join(bundle, manifest))).version;
const local = { HOUSESITTER_FLEET_GIST: 'fixture-gist', HOUSESITTER_MAC: 'fixture-mac', HOUSESITTER_EXPECT_MAC: 'fixture-label' };

function cli(kvm, args, options = {}) {
  const file = path.join(kvm.root, 'config.json');
  const cfg = { macs: { studio: { kvm: { endpoints: [{ url: 'https://studio.example.invalid', fallback: true }] } } } };
  if (args[0] !== 'adopt') cfg.macs.studio.kvm.admin_password = 'env:FAKE_UNUSED';
  if (options.generated) cfg._generated = 'generated from fixture.json';
  fs.writeFileSync(file, JSON.stringify(cfg));
  const env = { ...process.env, HOME: kvm.root, HOUSESITTER_CONFIG: file, FAKE_PLUGIN: kvm.dir, NO_COLOR: '1', ...options.env };
  const r = spawnSync(process.execPath, ['--import', './test/fixtures/kvm-plugin-cli.mjs', 'bin/housesitter.mjs', ...args], {
    cwd: path.join(import.meta.dirname, '..'), encoding: 'utf8', env,
  });
  assert.doesNotMatch(r.stdout + r.stderr, /fixture-(?:label|gist|mac|private)|unexpected host operation/);
  if (options.generated) assert.equal(fs.readFileSync(file, 'utf8'), JSON.stringify(cfg));
  return r;
}

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kvm-'));
  const dir = path.join(root, 'plugins/housesitter');
  const read = (file) => fs.readFileSync(path.join(dir, file), 'utf8');
  const write = (file, data) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), data);
  };
  const install = (version = '0.6.131', env = local) => {
    write(manifest, JSON.stringify({ name: 'housesitter', version }));
    write('.mcp.json', JSON.stringify({ mcpServers: {
      housesitter: { command: 'python3', args: ['mcp/server.py'], env, disabled: true },
      other: { command: 'fixture-command' },
    } }));
    write('mcp/server.py', '# old code');
    write('local.txt', 'fixture-note');
  };

  const { s, world, deps } = fakeDeps({ apiClosed: false });
  const name = 'studio', refs = defaultRefs(name);
  s.rootKeys.push('fixture');
  s.files['/etc/kvmd/user/housesitter/config.json'] = JSON.stringify({ name, unlock: false });
  world.st.inited = true;
  world.st.adminPassword = 'fixture-admin';
  deps.secrets.set(refs.admin, world.st.adminPassword);
  const fake = deps.ssh;
  deps.ssh = async (cmd, input) => {
    if (!cmd.includes(destination)) return fake(cmd, input);
    assert.equal(cmd, `python3 -IB - ${destination}`);
    return spawnSync('python3', ['-IB', '-', dir], { input, encoding: 'utf8' });
  };
  const lines = [];
  const run = (dryRun = false) => adopt({ name, refs, mac: {}, deps, dryRun, notify: 'https://example.invalid/push', say: (line) => lines.push(line) });
  return { dir, root, read, write, install, run, lines, deps, inspect: () => readKvmPlugin(deps.ssh) };
}

test('status and doctor report the installed plugin, keep alert facts and never update the KVM', () => {
  const kvm = fixture();
  const read = (command, flags, env) => {
    const r = cli(kvm, [command, 'studio', '--local', ...flags], { env });
    assert.equal(r.status, command === 'doctor' && flags.includes('--private') ? 3 : 0, r.stderr);
    assert.doesNotMatch(r.stderr, /fixture install|fixture check-in/);
    return r.stdout;
  };
  const json = (command, env) => JSON.parse(read(command, ['--json'], env));
  assert.equal(json('status').kvm_plugin.state, 'missing');
  kvm.install();
  for (const command of ['status', 'doctor']) {
    const report = json(command);
    assert.equal(report.sitter.state, 'healthy');
    assert.ok(report.kvm_alerts && report.startup);
    assert.deepEqual(report.kvm_plugin, { state: 'behind', installed: '0.6.131', release, missing: [], unresolved: [] });
    for (const flags of [['--plain'], ['--private']]) {
      const text = read(command, flags);
      assert.match(text, /Housesitter plugin: 0\.6\.131 installed \(behind\).*bundled/);
      assert.ok(text.includes(release));
      assert.match(text, /housesitter update-kvm studio/);
    }
  }
  assert.equal(json('status', { FAKE_NO_ADMIN: '1' }).kvm_plugin.state, 'unknown');
  kvm.install('0.6.131', { ...local, HOUSESITTER_MAC: '${HOUSESITTER_MAC:-fixture-private}' });
  assert.match(read('doctor', ['--plain']), /fallback in \.mcp\.json: HOUSESITTER_MAC.*explicitly.*housesitter update-kvm studio/);
  assert.equal(JSON.parse(kvm.read(manifest)).version, '0.6.131');
  assert.equal(kvm.read('mcp/server.py'), '# old code');
});

test('only a plugin failure allows --this-mac check-in to continue, still respecting generated config', () => {
  const kvm = fixture();
  kvm.install('0.6.131', { ...local, HOUSESITTER_FLEET_GIST: '${HOUSESITTER_FLEET_GIST:-fixture-private}' });
  const args = ['adopt', 'studio', '--this-mac'];
  const result = cli(kvm, [...args, '--json']);
  assert.equal(result.status, 1, result.stderr);
  const { results } = JSON.parse(result.stdout);
  assert.deepEqual(results.filter((r) => !r.ok && !r.decision).map((r) => r.id), ['plugin']);
  assert.match(result.stderr, /fixture check-in as Ada's Mac mini\n[\s\S]*fixture install/);
  const workers = [...result.stderr.matchAll(/fixture prompt worker (.*)/g)].map((m) => JSON.parse(m[1]));
  assert.deepEqual(workers, [{ state: path.join(kvm.root, 'Library/Caches/housesitter/restart-copilot'), more: [], stdin: 'ignore', detached: true,
    options: { kind: 'check-in', file: path.join(kvm.root, 'check-in-prompts.json'), name: "Ada's Mac mini", kvm: null, close: false } }], 'a check-in by hand looks at prompts once, and closes none');
  const generated = cli(kvm, args, { generated: true });
  assert.equal(generated.status, 1, generated.stderr);
  assert.match(generated.stdout, /nothing was sent or installed.*generated from fixture\.json/);
  const blocked = cli(kvm, args, { env: { FAKE_HARDEN_FAILS: '1' } });
  assert.equal(blocked.status, 1);
  assert.match(blocked.stdout, /not hardened/);
  assert.doesNotMatch(generated.stderr + blocked.stderr, /fixture check-in|fixture install|fixture prompt worker/);
  assert.equal(fs.existsSync(path.join(kvm.root, 'Library/LaunchAgents')), false);
});

test('a KVM keeps the name its Mac has, and else gets the good one that the Mac checks in by', async () => {
  const name = 'studio', refs = defaultRefs(name), file = '/etc/kvmd/user/housesitter/config.json';
  for (const [had, about, want] of [
    [undefined, undefined, { name: "Ada's Mac mini" }],
    [{ name: 'Den', kind: 'personal', agent: 'Ada' }, undefined, { name: 'Den', kind: 'personal', agent: 'Ada' }],
    [{ kind: 'personal' }, { agent: 'Ada' }, { kind: 'personal', agent: 'Ada', name: "Ada's Mac mini" }],
    [{ name: 'Den' }, { name: 'Attic' }, { name: 'Attic' }],
  ]) {
    const { s, world, deps } = fakeDeps({ apiClosed: false });
    s.rootKeys.push('fixture');
    s.files[file] = JSON.stringify({ name, unlock: false, ...(had ? { about: had } : {}) });
    world.st.inited = true;
    world.st.adminPassword = 'fixture-admin';
    deps.secrets.set(refs.admin, world.st.adminPassword);
    const x = { name, refs, mac: about ? { about } : {}, deps, say: () => {}, goodName: () => "Ada's Mac mini" };
    await adopt(x);
    assert.deepEqual(JSON.parse(s.files[file]).about, want);
    assert.deepEqual(x.about, want, 'and the Mac checks in by it');
  }
});

test('the installed version check distinguishes drift, no plugin and no reliable answer without writing', async (t) => {
  const kvm = fixture();
  t.after(() => fs.rmSync(kvm.root, { recursive: true, force: true }));
  assert.equal((await kvm.inspect()).state, 'missing');
  assert.equal(fs.existsSync(kvm.dir), false);
  for (const [version, state] of [['0.6.9', 'behind'], [release, 'current'], ['10.0.0', 'newer']]) {
    kvm.install(version);
    const p = await kvm.inspect();
    assert.deepEqual(p, { state, installed: version, release, missing: [], unresolved: [] });
    const { text } = pluginItem(p);
    assert.ok(text.includes(version) && text.includes(release) && text.includes(state), text);
    assert.equal(kvm.read('mcp/server.py'), '# old code');
  }
  fs.rmSync(path.join(kvm.dir, manifest));
  assert.deepEqual(await kvm.inspect(), { state: 'unknown', installed: null, release, reason: 'manifest-missing' });
  kvm.write(manifest, 'fixture-private');
  assert.deepEqual(await kvm.inspect(), { state: 'unknown', installed: null, release, reason: 'manifest-invalid' });
  assert.deepEqual(await readKvmPlugin(null), { state: 'unknown', installed: null, release, reason: 'access' });
  assert.deepEqual(await readKvmPlugin(async () => ({ status: 0, stdout: 'fixture-private' })), { state: 'unknown', installed: null, release, reason: 'answer' });
});

test('the device helper reports a locked plugins folder and hides manifest read errors', async (t) => {
  const kvm = fixture();
  t.after(() => fs.rmSync(kvm.root, { recursive: true, force: true }));
  kvm.install(release);
  const helper = fs.readFileSync(new URL('../device/kvm-plugin.py', import.meta.url), 'utf8');
  const check = (code, files = '{}') => {
    const r = spawnSync('python3', ['-IB', '-', kvm.dir], {
      input: `${helper}\n${code}\nmain(${JSON.stringify(release)}, ${files}, proc=sys.argv[1])\n`, encoding: 'utf8',
    });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stderr, '');
    return JSON.parse(r.stdout);
  };
  assert.deepEqual(check(`held = os.open(Path(sys.argv[1]).parent, os.O_RDONLY)
fcntl.flock(held, fcntl.LOCK_EX | fcntl.LOCK_NB)`, '{"not a release file": ""}'), { state: 'unknown', reason: 'busy' });
  assert.deepEqual(check(`def regular(_):
    raise PermissionError("fixture-private")`), { state: 'unknown', reason: 'plugin-unreadable' });
  assert.equal(JSON.parse(kvm.read(manifest)).version, release);
});

test("a normal sitter update reports the agent plugin upgrade and keeps this KVM's own settings", async () => {
  const kvm = fixture();
  kvm.install('0.6.131', { ...local, CUSTOM: 'fixture-extra' });
  fs.symlinkSync('../other', path.join(kvm.dir, 'local-link'));
  const results = await kvm.run();
  assert.ok(results.find((r) => r.id === 'start')?.ok);
  const receipt = kvm.lines.filter((s) => /plugin/i.test(s)).join('\n');
  assert.match(receipt, /0\.6\.131/);
  assert.ok(receipt.includes(release));
  assert.match(receipt, /next start|until .*start/);
  assert.equal(JSON.parse(kvm.read(manifest)).version, release);
  const tracked = spawnSync('git', ['ls-files', '-z', '--', '.'], { cwd: bundle, encoding: 'utf8' });
  assert.equal(tracked.status, 0, tracked.stderr);
  const shipped = tracked.stdout.split('\0').filter((file) => file && !/(^|\/)__pycache__\/|\.py[co]$/.test(file));
  assert.ok(shipped.includes('mcp/server.py'));
  for (const file of shipped) {
    if (file !== '.mcp.json') assert.ok(fs.readFileSync(path.join(kvm.dir, file)).equals(fs.readFileSync(path.join(bundle, file))), file);
  }
  assert.equal(kvm.read('local.txt'), 'fixture-note');
  assert.equal(fs.readlinkSync(path.join(kvm.dir, 'local-link')), '../other');
  const { housesitter, other } = JSON.parse(kvm.read('.mcp.json')).mcpServers;
  assert.equal(housesitter.type, 'stdio', 'new shipped metadata');
  assert.equal(housesitter.disabled, true);
  assert.equal(other.command, 'fixture-command');
  for (const [key, value] of Object.entries({ ...local, CUSTOM: 'fixture-extra' })) assert.equal(housesitter.env[key], value);
  assert.doesNotMatch(JSON.stringify([results, kvm.lines]), /fixture-/);
  const inode = fs.statSync(kvm.dir).ino;
  assert.equal((await kvm.inspect()).state, 'current');
  await kvm.run();
  assert.equal(fs.statSync(kvm.dir).ino, inode, 'already current');
});

test('a watcher on old code is a warning, never a failed update', async () => {
  const answer = (watcher) => ({ ssh: async () => ({ status: 0, stdout: JSON.stringify({ state: 'current', installed: release, missing: [], unresolved: [], watcher }) }) });
  for (const [watcher, says] of [['changing', /its watcher starts the new code within minutes/], ['old', /still runs the code from before.*update-kvm studio/], ['by-hand', /nothing on the KVM would start it again/], ['unknown', /can't tell whether.*update-kvm studio/]]) {
    const p = await readKvmPlugin(answer(watcher).ssh), item = pluginItem(p, 'studio');
    assert.equal(item.dot, 'warn');
    assert.match(item.text, says);
    assert.equal((await updateKvmPlugin({ name: 'studio', deps: answer(watcher) })).ok, true);
  }
  assert.equal('watcher' in await readKvmPlugin(answer('constructor').ssh), false);
});

test('adoption never creates an agent plugin or downgrades a newer one', async () => {
  const kvm = fixture();
  await kvm.run();
  assert.equal(fs.existsSync(kvm.dir), false);
  kvm.install('9.0.0');
  await kvm.run();
  assert.equal(JSON.parse(kvm.read(manifest)).version, '9.0.0');
  assert.equal(kvm.read('mcp/server.py'), '# old code');
  kvm.install();
  const dry = await kvm.run(true);
  assert.match(dry.find((r) => /plugin/i.test(r.title))?.detail, /would/);
  assert.equal(JSON.parse(kvm.read(manifest)).version, '0.6.131', 'dry run');
});

test('an unreadable or unrecognized plugin fails without exposing its settings or blocking the sitter', async () => {
  for (const [file, text] of [
    [manifest, '{"fixture-private":'],
    [manifest, '{"name":"other","version":"0.6.131"}'],
    [manifest, '{"name":"housesitter","version":"fixture-private"}'],
    ['.mcp.json', '{"fixture-private":'],
    ['.mcp.json', '{"mcpServers":{"housesitter":{}}}'],
    ['.mcp.json', '{"mcpServers":{"housesitter":{"env":[]}}}'],
  ]) {
    const kvm = fixture();
    kvm.install();
    kvm.write(file, text);
    const results = await kvm.run();
    assert.ok(results.find((r) => r.id === 'start')?.ok);
    assert.ok(results.find((r) => r.id === 'harden')?.ok);
    assert.ok(results.some((r) => !r.ok && !r.decision && /plugin/i.test(r.title)));
    assert.doesNotMatch(JSON.stringify([kvm.lines, results]), /fixture-/);
    assert.equal(kvm.read(file), text);
    assert.equal(kvm.read('mcp/server.py'), '# old code');
  }
});

test('a lost receipt never claims success and does not prevent the normal start and hardening', async () => {
  const kvm = fixture();
  kvm.install();
  const send = kvm.deps.ssh;
  kvm.deps.ssh = async (cmd, input) => {
    const result = await send(cmd, input);
    if (cmd.includes(destination)) throw new Error('fixture-private');
    return result;
  };
  const results = await kvm.run();
  assert.ok(results.some((r) => r.id === 'plugin' && !r.ok && !r.decision && /could not confirm/i.test(r.detail)));
  assert.doesNotMatch(JSON.stringify([kvm.lines, results]), /fixture-/);
  for (const id of ['start', 'harden']) assert.ok(results.find((r) => r.id === id)?.ok);
  assert.equal(JSON.parse(kvm.read(manifest)).version, release);
});

test('an ambiguous heartbeat fallback keeps the existing plugin and names only the affected setting', async () => {
  for (const key of ['HOUSESITTER_FLEET_GIST', 'HOUSESITTER_MAC']) {
    const kvm = fixture();
    kvm.install('0.6.131', { ...local, [key]: `\${${key}:-fixture-local}` });
    const saved = kvm.read('.mcp.json');
    const results = await kvm.run();
    const step = results.find((r) => r.id === 'plugin');
    assert.equal(step.ok, false);
    assert.ok(!step.decision && step.detail.includes(key));
    assert.match(step.detail, /fallback.*\.mcp\.json.*housesitter update-kvm studio/i);
    const probe = await kvm.inspect();
    assert.deepEqual(probe.fallback, [key]);
    assert.doesNotMatch(JSON.stringify([kvm.lines, results, probe]), /fixture-/);
    assert.equal(kvm.read('.mcp.json'), saved);
    assert.equal(JSON.parse(kvm.read(manifest)).version, '0.6.131');
    assert.equal(kvm.read('mcp/server.py'), '# old code');
    for (const id of ['start', 'harden']) assert.ok(results.find((r) => r.id === id)?.ok);
  }
});

test('adopt distinguishes missing heartbeat settings from unresolved references to the agent environment', async () => {
  for (const placeholder of [undefined, ' ', '${HOUSESITTER_FLEET_GIST:-}', '${CUSTOM_GIST}']) {
    const kvm = fixture();
    kvm.install('0.6.131', { HOUSESITTER_MAC: 'fixture-mac', HOUSESITTER_FLEET_GIST: placeholder });
    const results = await kvm.run();
    const lines = kvm.lines.filter((s) => /plugin/i.test(s)).join('\n');
    assert.match(lines, /HOUSESITTER_FLEET_GIST/);
    assert.match(lines, placeholder?.trim() ? /environment.*(unknown|not verified|unverified)|check .*environment/i : /missing|empty/i);
    assert.doesNotMatch(lines, /HOUSESITTER_MAC|fixture-/);
    assert.doesNotMatch(JSON.stringify(results), /fixture-/);
    if (placeholder) assert.equal(JSON.parse(kvm.read('.mcp.json')).mcpServers.housesitter.env.HOUSESITTER_FLEET_GIST, placeholder);
    assert.equal(JSON.parse(kvm.read(manifest)).version, release);
  }
});

for (const fault of ['interrupted transfer', 'failed swap', 'local edit during staging']) test(`${fault}: adopt reports the failure and leaves the old plugin intact`, async () => {
  const kvm = fixture();
  kvm.install();
  const send = kvm.deps.ssh;
  kvm.deps.ssh = async (cmd, input) => {
    if (!cmd.includes(destination)) return send(cmd, input);
    const inject = `import sys
from pathlib import Path
def deny(event, args):
    if event == 'os.rename' and ${fault === 'local edit during staging' ? 'True' : 'False'}:
        (Path(sys.argv[1]) / 'local-added.txt').write_text('keep this edit')
    if event == 'ctypes.dlsym' and args[1] in ('renameat2', 'renamex_np') and ${fault === 'failed swap' ? 'True' : 'False'}:
        raise OSError('fixture-private')
sys.addaudithook(deny)
`;
    const result = await send(cmd, fault === 'interrupted transfer' ? input.slice(0, Math.floor(input.length / 2)) : inject + input);
    return { ...result, stderr: 'fixture-private' };
  };
  const results = await kvm.run();
  const step = results.find((r) => r.id === 'plugin');
  assert.ok(!step.ok && !step.decision);
  const reason = { 'interrupted transfer': /could not confirm/i, 'failed swap': /atomic exchange/i, 'local edit during staging': /changed during/i };
  assert.match(step.detail, reason[fault]);
  assert.match(step.detail, /housesitter update-kvm studio/);
  assert.doesNotMatch(JSON.stringify([kvm.lines, results]), /fixture-/);
  assert.equal(JSON.parse(kvm.read(manifest)).version, '0.6.131');
  assert.equal(kvm.read('mcp/server.py'), '# old code');
  if (fault === 'local edit during staging') assert.equal(kvm.read('local-added.txt'), 'keep this edit');
  assert.deepEqual(fs.readdirSync(path.dirname(kvm.dir)), ['housesitter']);
  assert.deepEqual(fs.readdirSync(kvm.root), ['plugins']);
});

test('a link in a shipped path cannot redirect a plugin update into local files', async () => {
  const kvm = fixture();
  kvm.install();
  const other = path.join(kvm.dir, '../other');
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(other, 'SKILL.md'), 'fixture-private');
  fs.mkdirSync(path.join(kvm.dir, 'skills'));
  fs.symlinkSync(other, path.join(kvm.dir, 'skills/housesitter'));
  const results = await kvm.run();
  assert.ok(results.some((r) => !r.ok && !r.decision && /plugin/i.test(r.title)));
  assert.equal(JSON.parse(kvm.read(manifest)).version, '0.6.131');
  assert.equal(kvm.read('mcp/server.py'), '# old code');
  assert.equal(fs.readFileSync(path.join(other, 'SKILL.md'), 'utf8'), 'fixture-private');
});
