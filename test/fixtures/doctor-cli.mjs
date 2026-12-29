// Exercise the real Doctor with a healthy fake KVM and two controllers. No sockets or host commands.
import child from 'node:child_process';
import fs from 'node:fs';
import https from 'node:https';
import { registerHooks, syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import { fakeWorld } from '../../src/fake.mjs';
import { PLUGIN_COMMAND } from '../../src/kvm-plugin.mjs';
import { REPORTS_COMMAND } from '../../src/kvm-reports.mjs';
import { connect as connectKvm } from '../../src/kvmd.mjs';
export { summarise } from '../../src/kvmd.mjs';

const world = fakeWorld({ adminPassword: 'fixture' });
export const connect = (options) => connectKvm({ ...options, request: world.request });
registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.endsWith('/bin/housesitter.mjs') && specifier === '../src/kvmd.mjs') return { shortCircuit: true, url: import.meta.url };
    return next(specifier, context);
  },
});

const denied = () => { throw new Error('unexpected host operation'); };
const exists = fs.existsSync, read = fs.readFileSync;
fs.existsSync = (file) => String(file).endsWith('/housesitter-studio-ecdsa') || exists(file);
fs.readFileSync = (file, ...args) => {
  if (String(file).endsWith('/housesitter-studio-known_hosts')) return 'fixture';
  if (String(file).endsWith('/peer-key.json')) return JSON.stringify({ kid: process.env.FIXTURE_HERE ? 'mac-laptop' : 'mac-desk', key: '0'.repeat(64) });
  return read(file, ...args);
};
os.hostname = () => process.env.FIXTURE_HERE || 'desk.local';
globalThis.fetch = https.request = child.spawn = denied;
child.spawnSync = (file, args) => {
  if (file !== '/usr/bin/ssh') return denied();
  const cmd = args.at(-1);
  if (cmd.endsWith('sitter.py do status')) {
    const secrets = { mac: true, ...JSON.parse(process.env.FIXTURE_SIGNERS) };
    const result = { name: 'studio', state: 'healthy', at: Date.now(), password: 'verified', secrets, obs: { screen: 'desktop' } };
    return { status: 0, stdout: JSON.stringify({ ok: true, result }) };
  }
  if (cmd === 'true') return { status: 0 };
  if (cmd === PLUGIN_COMMAND) return { status: 0, stdout: '{"state":"missing"}' };
  if (cmd === REPORTS_COMMAND) return { status: 0, stdout: process.env.FIXTURE_REPORTS || '{"state":"not-installed"}' };
  return denied();
};
child.execFile = (file, args, opts, done) => {
  const host = args.at(-2);
  if (file !== '/usr/bin/ssh' || !['desk', 'air'].includes(host) || !args.at(-1).endsWith("'doctor' 'studio' '--json' '--local'")) return denied();
  const where = host === 'desk' ? 'desk' : 'Laptop.local';
  const access = process.env.FIXTURE_NO_ID ? [] : [{ where, rootKey: process.env.FIXTURE_ROOT || 'yes', password: 'yes', ...(process.env.FIXTURE_KID && host === 'air' ? { signer: process.env.FIXTURE_KID } : {}) }];
  done(null, JSON.stringify({ access }), '');
  return {};
};
syncBuiltinESMExports();
