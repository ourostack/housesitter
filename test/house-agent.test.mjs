// The real `fleet check-in` against a made-up launchd, Tailscale, KVM, agent and Worker: who reports a copy, and who retires it.
import './setup.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const LABEL = 'bot.ouro.housesitter.check-in', KEY = `${'a'.repeat(64)}.${'b'.repeat(32)}.${'c'.repeat(64)}`;
const loader = `
  import child from 'node:child_process';
  import fs from 'node:fs';
  import { syncBuiltinESMExports } from 'node:module';
  const made = JSON.parse(process.env.MADE_UP), exists = fs.existsSync, note = (x) => fs.appendFileSync(process.env.SEEN, JSON.stringify(x) + '\\n');
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  Object.defineProperty(process, 'ppid', { get: () => made.launchd ? 1 : 4242 });
  fs.existsSync = (f) => String(f).endsWith('/tailscale') ? f === '/usr/local/bin/tailscale' : exists(f);
  child.spawnSync = (file, args) => {
    if (file === '/usr/bin/pmset') return { status: 0, stdout: made.sleeps ? 'InternalBattery-0' : '' };
    if (file === '/usr/bin/profiles') return { status: 0, stdout: made.unsaid ? '' : 'MDM enrollment: No' };
    if (file.endsWith('/tailscale')) return made.offline ? { status: 1 } : { status: 0, stdout: JSON.stringify({ Peer: { a: { DNSName: 'desk.example.ts.net.', Tags: ['tag:kvm'], Online: true } } }) };
    if (file.endsWith('/ouro-v2')) return ['ferry', 'gull'].includes(args[2]) ? { status: 0, stdout: JSON.stringify({ data: { agent: args[2], ready: true, daemon_running: true } }) } : { status: 1, stdout: '{"ok":false}' }; // a running agent answers only to its own spelling
    if (file === '/usr/bin/sudo') return { status: 0 };
    return { status: 1, stdout: '', stderr: 'made up' };
  };
  child.execFile = (file, args, opts, done) => { note({ launchctl: args[0] }); done(null, made.off ? '"${LABEL}" => disabled' : '', ''); };
  syncBuiltinESMExports();
  globalThis.fetch = async (url, opts) => {
    if (url.endsWith(':8443/api/macs')) return Response.json({ macs: [] });
    if (url.endsWith(':8443/api/check-in')) { const b = JSON.parse(opts.body); note({ page: b.gone ? 'gone' : 'on' }); return Response.json({ ok: true, house: b.house ? ['${KEY}'] : undefined }); }
    if (!url.includes('/here/')) throw new Error('unexpected request');
    note({ here: opts.body ? JSON.parse(opts.body) : null });
    return made.worker === 'down' ? Response.json({}, { status: 503 }) : Response.json({ watched: true });
  };`;

function mac(t, fleet) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-house-agent-')), config = path.join(dir, 'config.json'), seen = path.join(dir, 'seen');
  const set = (f) => fs.writeFileSync(config, JSON.stringify({ macs: {}, fleet: f }));
  set(fleet);
  fs.writeFileSync(path.join(dir, 'house.json'), JSON.stringify([KEY]));
  for (const agent of ['ferry', 'gull']) fs.mkdirSync(path.join(dir, 'AgentBundles', `${agent}.ouro`), { recursive: true });
  const run = (args, { job = false, launchd = job, ...made } = {}) => {
    fs.writeFileSync(seen, '');
    const r = spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(loader)}`, fileURLToPath(new URL('../bin/housesitter.mjs', import.meta.url)), 'fleet', 'check-in', ...args], {
      encoding: 'utf8', timeout: 60000, env: { ...process.env, HOME: dir, HOUSESITTER_CONFIG: config, XPC_SERVICE_NAME: job ? LABEL : '0', SEEN: seen, MADE_UP: JSON.stringify({ ...made, launchd }), NO_COLOR: '1' },
    });
    const all = fs.readFileSync(seen, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    return { ...r, all, said: all.filter((x) => x.here).map(({ here }) => here.gone ? 'gone' : `ready=${here.ready}`), tags: all.filter((x) => x.here).map(({ here }) => here.agent) };
  };
  return { set, run, job: (made) => run(['--quiet'], { job: true, ...made }) };
}
const on = { name: 'Studio', kind: 'personal', agent: 'Ferry', house: 'on' };

test('only the job that runs each minute reports the agent, never a run by hand', (t) => {
  const m = mac(t, on);
  assert.deepEqual(m.job().said, ['ready=true']);
  for (const args of [[], ['--agent', 'Gull'], ['--kind', 'work']]) {
    const r = m.run(args);
    assert.deepEqual([r.said, r.all.some((x) => x.page === 'on')], [[], true], args.join(' ') || 'a plain check-in');
  }
  assert.deepEqual(m.run(['--agent', 'Gull'], { job: true, launchd: false }).said, [], 'nor one by an agent the job started');
});

test('an install reports the copy once its job is loaded, and not when that failed or the job is off', (t) => {
  const m = mac(t, on), install = ['--install', '--agent', 'Gull'];
  const r = m.run(install);
  assert.deepEqual(r.said, ['ready=true'], r.stderr);
  assert.ok(r.all.findIndex((x) => x.launchctl === 'bootstrap') < r.all.findIndex((x) => x.here) && r.all.some((x) => x.launchctl === 'bootstrap'));
  assert.match(r.stdout, /hears if Gull can't answer on any of its Macs/);
  assert.deepEqual([m.run(install, { offline: true }).said, m.run(install, { off: true }).said], [[], []]);
});

test('the job retires the copy when the agent, the house or the Mac changes, and only then', (t) => {
  const m = mac(t, on);
  const [ferry] = m.job().tags;
  assert.deepEqual(m.job({ unsaid: true }).said, [], 'macOS not saying once changes nothing');
  assert.deepEqual(m.job().said, ['ready=true']);
  m.set({ ...on, agent: 'Gull' });
  const renamed = m.job();
  assert.deepEqual([renamed.said, renamed.tags[0]], [['gone', 'ready=true'], ferry]);
  assert.notEqual(renamed.tags[1], ferry);
  assert.deepEqual(m.job({ sleeps: true }).said, ['gone']);
  assert.deepEqual(m.job({ sleeps: true }).said, []);
  assert.deepEqual(m.job().said, ['ready=true']);
  m.set({ ...on, house: 'off' });
  assert.deepEqual(m.job().said, ['gone']);
});

test('uninstalling with the Worker down still takes this Mac off the page, says what is left, and finishes later', (t) => {
  const m = mac(t, on);
  m.job();
  const r = m.run(['--uninstall'], { worker: 'down' });
  assert.deepEqual([r.said, r.all.some((x) => x.page === 'gone')], [['gone'], true]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /may still hear that its agent can't answer/);
  const again = m.run(['--uninstall']);
  assert.deepEqual([again.said, again.status], [['gone'], 0], again.stdout + again.stderr);
  assert.deepEqual(m.run([]).said, [], 'and a check-in by hand does not bring it back');
});
