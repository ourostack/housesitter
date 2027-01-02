import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const installed = process.env.RELEASE_PACKAGE;

test('the website setup uses the README install command and includes status', { skip: !process.env.WEBSITE_PAGE }, () => {
  const readme = fs.readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const page = fs.readFileSync(process.env.WEBSITE_PAGE, 'utf8');
  const install = readme.match(/^npm install -g .*ourostack\/housesitter.*$/gm);
  assert.equal(install?.length, 1, 'expected one README install command');
  const block = page.match(/<pre\b[^>]*\bid="housesitter-install"[^>]*><code>([\s\S]*?)<\/code><\/pre>/);
  assert.ok(block, 'website setup block not found');
  const lines = block[1].split('\n').map((line) => line.trim());
  assert.equal(lines.filter((line) => line.startsWith('npm install -g ')).length, 1);
  assert.ok(lines.includes(install[0]), 'website install command differs from README');
  assert.ok(lines.includes('housesitter status studio'), 'website setup must include housesitter status studio');
});

test('the README release adopts over an older KVM plugin', { skip: !installed }, async () => {
  const { adopt, defaultRefs, fakeDeps } = await import(pathToFileURL(path.join(installed, 'src/adopt.mjs')));
  const { PLUGIN_COMMAND } = await import(pathToFileURL(path.join(installed, 'src/kvm-plugin.mjs')));
  const release = JSON.parse(fs.readFileSync(path.join(installed, 'package.json'))).version;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'release-kvm-'));
  const dir = path.join(root, 'plugin');
  const manifest = '.claude-plugin/plugin.json';
  fs.mkdirSync(path.join(dir, '.claude-plugin'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'mcp'));
  fs.writeFileSync(path.join(dir, manifest), JSON.stringify({ name: 'housesitter', version: '0.6.225' }));
  fs.writeFileSync(path.join(dir, '.mcp.json'), JSON.stringify({ mcpServers: {
    housesitter: { command: 'python3', args: ['mcp/server.py'], env: { HOUSESITTER_FLEET_GIST: 'fixture', HOUSESITTER_MAC: 'fixture' } },
  } }));
  fs.writeFileSync(path.join(dir, 'mcp/server.py'), '# old code');

  const { s, world, deps } = fakeDeps({ apiClosed: false });
  const name = 'studio', refs = defaultRefs(name);
  s.rootKeys.push('fixture');
  s.files['/etc/kvmd/user/housesitter/config.json'] = JSON.stringify({ name, unlock: false });
  world.st.inited = true;
  world.st.adminPassword = 'fixture-admin';
  deps.secrets.set(refs.admin, world.st.adminPassword);
  const ssh = deps.ssh;
  deps.ssh = async (cmd, input) => cmd === PLUGIN_COMMAND
    ? spawnSync('python3', ['-IB', '-', dir], { input, encoding: 'utf8' })
    : ssh(cmd, input);
  const results = await adopt({ name, refs, mac: {}, deps, notify: 'https://example.invalid/push', say: () => {} });
  const plugin = results.find((result) => result.id === 'plugin');
  assert.equal(plugin?.ok, true, JSON.stringify(plugin));
  assert.equal(plugin.plugin.previous, '0.6.225');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, manifest))).version, release);
  assert.deepEqual(fs.readFileSync(path.join(dir, 'mcp/server.py')), fs.readFileSync(path.join(installed, 'plugins/housesitter/mcp/server.py')));
});
