// Run the CLI and the device helper against one temporary plugin tree. Nothing
// can connect to a KVM or start a service.
import child from 'node:child_process';
import fs from 'node:fs';
import https from 'node:https';
import { registerHooks, syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultRefs, fakeDeps } from '../../src/adopt.mjs';
import { PLUGIN_COMMAND } from '../../src/kvm-plugin.mjs';
import { UPDATE_COMMAND } from '../../src/kvm-update.mjs';
import { realTell as sendNotice } from '../../src/recovery.mjs';
import { knownHostsPath } from '../../src/sitter.mjs';
export * from '../../src/adopt.mjs';
export * from '../../src/recovery.mjs';

const spawn = child.spawnSync;
const exists = fs.existsSync;
const device = (input) => spawn('python3', ['-IB', '-', process.env.FAKE_PLUGIN], { input, encoding: 'utf8' });
const denied = () => { throw new Error('unexpected host operation'); };
os.hostname = () => 'controller.local';
https.request = () => { throw new Error('offline'); };
fs.existsSync = (file) => {
  if (path.basename(String(file)) === 'housesitter-studio-ecdsa') return true;
  if (String(file).endsWith('/tailscale')) return file === '/usr/local/bin/tailscale';
  return exists(file);
};
const promptWorker = fileURLToPath(new URL('../../src/prompt-job.mjs', import.meta.url));
// Only adopt --this-mac checks in, so only it may start the prompt worker. The test compares the whole call.
child.spawn = (file, args, opts) => {
  if (!process.argv.includes('--this-mac') || file !== process.execPath || args[0] !== promptWorker) return denied();
  const [state, options, ...more] = args.slice(1), { stdio, ...rest } = opts;
  console.error(`fixture prompt worker ${JSON.stringify({ state, options: JSON.parse(options), more, stdin: stdio[0], ...rest })}`);
  return { on() { return this; }, unref() {} };
};
child.execFile = (file, args, opts, done) => (file === '/usr/bin/osascript' ? done(null, '[]', '') : denied()); // no window is open
child.spawnSync = (file, args, opts) => {
  if (file === '/usr/sbin/scutil') return { status: 0, stdout: "Ada's Mac mini\n" };
  if (file === '/usr/sbin/system_profiler') return { status: 0, stdout: '      Model Name: Mac mini\n' };
  if (file === '/usr/bin/pmset') return { status: 0, stdout: '' };
  if (file === '/bin/launchctl' && args[0] === 'print') return { status: 0, stdout: '' }; // only a Mac with the Spotlight job asks
  if (file === '/usr/local/bin/tailscale') return { status: 0, stdout: JSON.stringify({ Peer: {
    studio: { DNSName: 'studio.example.ts.net.', Tags: ['tag:kvm'], Online: true },
  } }) };
  if (['/usr/bin/sudo', '/usr/bin/security'].includes(file)) return { status: 1, stderr: 'no root in a test' };
  const hosts = knownHostsPath('studio');
  if (file === '/usr/bin/ssh-keygen' && args[0] === '-F' && args.at(-1) === hosts) return spawn(file, args, opts);
  if (file !== '/usr/bin/ssh') return denied();
  if (process.env.FAKE_HOST_KEY) {
    if (!args.includes(`UserKnownHostsFile=${hosts}`)) return denied();
    const lookup = args.find((a) => a.startsWith('HostKeyAlias='))?.split('=')[1] ?? args.at(-2).slice('root@'.length);
    const pins = spawn('/usr/bin/ssh-keygen', ['-F', lookup, '-f', hosts], { encoding: 'utf8' });
    if (args.includes('StrictHostKeyChecking=accept-new') && pins.status === 1) {
      fs.appendFileSync(hosts, `\n${lookup} ${process.env.FAKE_HOST_KEY}\n`);
    } else if (!args.includes('StrictHostKeyChecking=yes') || !pins.stdout.split('\n').some((line) => line.split(/\s+/).slice(1, 3).join(' ') === process.env.FAKE_HOST_KEY)) {
      return { status: 255, stderr: 'Host key verification failed.' };
    }
  }
  if (args.at(-1).endsWith('sitter.py do status')) {
    const result = { state: 'healthy', name: 'studio', at: Date.now(), password: 'verified', secrets: { mac: true } };
    return { status: 0, stdout: JSON.stringify({ ok: true, result }) };
  }
  if (!args.includes('StrictHostKeyChecking=yes')) return denied();
  if (process.env.FAKE_NO_ADMIN) return { status: 255, stderr: 'no admin route' };
  if (args.at(-1) === 'true') return { status: 0, stdout: '' };
  if (args.at(-1) === PLUGIN_COMMAND) {
    if (process.env.FAKE_PLUGIN_REPLY) return JSON.parse(process.env.FAKE_PLUGIN_REPLY);
    return process.env.FAKE_UPDATE_NOTICES ? { status: 0, stdout: '{"state":"missing"}' } : device(opts.input);
  }
  if (args.at(-1) === UPDATE_COMMAND) return process.env.FAKE_UPDATE_REPLY ? JSON.parse(process.env.FAKE_UPDATE_REPLY) : { status: 0, stdout: '{"state":"current","version":"0.3.33"}' };
  return denied();
};
globalThis.fetch = async (url, opts) => {
  if (url === 'https://studio.example.ts.net:8443/api/macs') return Response.json({ own: { name: 'studio' } });
  if (url === 'https://studio.example.ts.net:8443/api/check-in' && opts.method === 'POST') {
    console.error(`fixture check-in as ${JSON.parse(opts.body).name}`);
    return Response.json({ ok: true });
  }
  return denied();
};
syncBuiltinESMExports();

export const hostIfconfig = () => '';
export function realDeps(name) {
  const { deps, world, s } = fakeDeps({ apiClosed: false });
  s.rootKeys.push('fixture');
  s.files['/etc/kvmd/user/housesitter/config.json'] = JSON.stringify({ name, unlock: false });
  world.st.inited = true;
  world.st.adminPassword = 'fixture';
  deps.secrets.set(defaultRefs(name).admin, world.st.adminPassword);
  s.hardenFails = Boolean(process.env.FAKE_HARDEN_FAILS);
  return { ...deps, ssh: (cmd, input) => cmd === PLUGIN_COMMAND ? device(input) : deps.ssh(cmd, input) };
}
export async function installAgent() {
  console.error('fixture install');
  return { ok: true };
}
export function realTell(options) {
  if (!process.env.FAKE_UPDATE_NOTICES) return sendNotice(options);
  const forRecipient = (recipient) => Object.assign(async (text) => {
    fs.appendFileSync(process.env.FAKE_UPDATE_NOTICES, `${JSON.stringify({ recipient, text })}\n`);
    return { ok: true };
  }, { recipient, forRecipient });
  return forRecipient(options.agent || 'caretaker');
}
registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.endsWith('/bin/housesitter.mjs') && ['../src/adopt.mjs', '../src/recovery.mjs'].includes(specifier)) {
      return { shortCircuit: true, url: import.meta.url };
    }
    return next(specifier, context);
  },
});
