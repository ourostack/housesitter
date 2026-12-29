// Real CLI, synthetic KVM and SSH answers only. Unexpected I/O fails closed.
import child from 'node:child_process';
import fs from 'node:fs';
import https from 'node:https';
import { registerHooks, syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import { fakeWorld } from '../../src/fake.mjs';
import { connect as connectKvm } from '../../src/kvmd.mjs';
export { summarise, httpsRequest, withWarm } from '../../src/kvmd.mjs';

const world = fakeWorld({ adminPassword: 'fixture' });
export const connect = (options) => connectKvm({ ...options, password: () => 'fixture', request: world.request });
registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.endsWith('/bin/housesitter.mjs') && specifier === '../src/kvmd.mjs' ||
        context.parentURL?.endsWith('/src/hands.mjs') && specifier === './kvmd.mjs') return { shortCircuit: true, url: import.meta.url };
    return next(specifier, context);
  },
});

const denied = () => { throw new Error('unexpected host operation in sitter status fixture'); };
const exists = fs.existsSync;
fs.existsSync = (file) => process.env.FIXTURE_STATUS_MODE !== 'unconfigured' && String(file).replace(/\\/g, '/').endsWith('/housesitter-studio-ecdsa') || exists(file);
os.hostname = () => 'synthetic-controller.local';
https.request = child.spawn = child.execFile = denied;
globalThis.fetch = async (url) => {
  const code = /^outbox-(401|403|404|429|500|502|503)$/.exec(process.env.FIXTURE_STATUS_MODE)?.[1];
  if (code && url === 'https://api.github.com/gists/synthetic-private-gist') return new Response('synthetic non-JSON reply', { status: Number(code) });
  return denied();
};
child.spawnSync = (file, args) => {
  if (file === '/usr/bin/security') return { status: 44, stdout: '', stderr: '' };
  if (file !== '/usr/bin/ssh') return denied();
  const cmd = args.at(-1);
  if (cmd === 'true') return { status: 255, stdout: '', stderr: 'synthetic fixture has no admin shell' };
  if (!cmd.endsWith('sitter.py do status')) return denied();
  switch (process.env.FIXTURE_STATUS_MODE) {
    case 'throw': throw new Error('SSH stand-in threw: Connection reset by peer');
    case 'empty': return { status: 0, stdout: '', stderr: '' };
    case 'failed': return { status: 1, stdout: '{"ok":false,"result":"status file is unreadable"}' };
    case 'malformed': return { status: 0, stdout: 'not JSON' };
    case 'healthy': return { status: 0, stdout: JSON.stringify({ ok: true, result: {
      name: 'studio', state: 'filevault', since: Date.now() - 60000, at: Date.now(), can: { unlock: true, plug: true }, obs: { screen: 'login' },
    } }) };
    case 'timeout': return { status: 255, stdout: '', stderr: 'ssh: connect to host demo-kvm.example.ts.net port 22: Operation timed out\n' };
    case 'private-diagnostic': return { status: 255, stdout: '', stderr: [
      'Connection reset by peer',
      ...['HTTP_AUTHORIZATION', 'authorization_header'].flatMap((name) =>
        [':', '='].map((delimiter) => `${name}${delimiter}Basic c3ludGhldGljOnNlY3JldA==`)),
      'api-key=Basic c3ludGhldGljOnNlY3JldA==',
      'access_token=Bearer synthetic-credential-material',
      'api-key=synthetic-key',
      'Authorization: Basic c3ludGhldGljOnNlY3JldA==',
      ...['token', 'NTLM', 'Negotiate'].map((scheme) => `Authorization: ${scheme} synthetic-credential-material`),
      'Authorization=Basic c3ludGhldGljOnNlY3JldA==',
      'Authorization = Bearer synthetic-credential-material',
      'proxy-authorization = Basic c3ludGhldGljOnNlY3JldA==',
      "ENOENT: no such file or directory, open 'C:\\Users\\Synthetic O'Brien\\.ssh\\controller key'",
      'Warning: Identity file /Users/Synthetic Owner/.ssh/controller key not accessible: No such file or directory.',
      "Warning: Identity file C:\\Users\\O'Brien\\SYNTHETIC_CLIENT\\.ssh\\controller key not accessible: No such file or directory.",
    ].join('\n') };
    default: return denied();
  }
};
syncBuiltinESMExports();
