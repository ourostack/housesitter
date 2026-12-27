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
  if (made.failLoad) {
    const timeout = globalThis.setTimeout;
    globalThis.setTimeout = (fn, ms, ...args) => timeout(fn, ms === 1000 ? 0 : ms, ...args); // skip the wait between launchd retries
  }
  child.execFile = (file, args, opts, done) => {
    if (file === '/usr/bin/osascript') return done(null, '[]', '');
    note({ launchctl: args[0], what: args.at(-1) });
    if (args[0] === 'print') return done(Object.assign(new Error('not found'), { code: 113 }), '', 'Could not find service');
    if (made.failLoad && args[0] === 'bootstrap') return done(new Error('refused'), '', 'bootstrap refused');
    done(null, args[0] === 'print-disabled' ? 'disabled services = {\\n' + (made.off ? '"${LABEL}" => disabled\\n' : '') + '}\\n' : '', '');
  };
  syncBuiltinESMExports();
  globalThis.fetch = async (url, opts) => {
    if (url.endsWith(':8443/api/macs')) return Response.json({ macs: [] });
    if (url.endsWith(':8443/api/check-in')) {
      const b = JSON.parse(opts.body);
      note({ page: b.gone ? 'gone' : 'on', problems: b.problems });
      return Response.json({ ok: true, house: b.house ? (made.noPhone ? [] : ['${KEY}']) : undefined });
    }
    if (!url.includes('/here/')) throw new Error('unexpected request');
    note({ here: opts.body ? JSON.parse(opts.body) : null });
    return made.worker === 'down' ? Response.json({}, { status: 503 }) : Response.json({ watched: true });
  };`;

function mac(t, fleet) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-house-agent-')), seen = path.join(dir, 'seen');
  const settings = fleet ? dir : path.join(dir, '.config', 'housesitter');
  const config = path.join(settings, 'config.json'), phones = path.join(settings, 'house.json');
  const set = (f) => fs.writeFileSync(config, JSON.stringify({ macs: {}, fleet: f }));
  if (fleet) {
    set(fleet);
    fs.writeFileSync(phones, JSON.stringify([KEY]));
  }
  for (const agent of ['ferry', 'gull']) fs.mkdirSync(path.join(dir, 'AgentBundles', `${agent}.ouro`), { recursive: true });
  const run = (args, { job = false, launchd = job, ...made } = {}) => {
    fs.writeFileSync(seen, '');
    const r = spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(loader)}`, fileURLToPath(new URL('../bin/housesitter.mjs', import.meta.url)), 'fleet', 'check-in', ...args], {
      encoding: 'utf8', timeout: 60000, env: { ...process.env, HOME: dir, HOUSESITTER_CONFIG: fleet ? config : undefined, XPC_SERVICE_NAME: job ? LABEL : '0', SEEN: seen, MADE_UP: JSON.stringify({ ...made, launchd }), NO_COLOR: '1' },
    });
    const all = fs.readFileSync(seen, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    return { ...r, all, said: all.filter((x) => x.here).map(({ here }) => here.gone ? 'gone' : `ready=${here.ready}`), tags: all.filter((x) => x.here).map(({ here }) => here.agent) };
  };
  return { config, phones, plist: path.join(dir, 'Library', 'LaunchAgents', `${LABEL}.plist`), set, run, job: (made) => run(['--quiet'], { job: true, ...made }) };
}
const on = { name: 'Studio', kind: 'personal', agent: 'Ferry', house: 'on' };
const installHouse = ['--install', '--kind', 'personal', '--house', 'on', '--agent', 'ferry'];

test('on a new Mac the minute job is installed before the iPhone is promised an alert', (t) => {
  const m = mac(t);
  assert.ok(!fs.existsSync(path.dirname(m.config)));
  const r = m.run(installHouse);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /now checks in every minute\n✓ your iPhone hears once if the whole house goes quiet/);
  assert.ok(r.all.some((x) => x.launchctl === 'bootstrap'));
  assert.match(fs.readFileSync(m.plist, 'utf8'), /<key>StartInterval<\/key><integer>60<\/integer>/);
  assert.equal(fs.statSync(path.dirname(m.config)).mode & 0o777, 0o700);
  assert.equal(fs.statSync(m.phones).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(fs.readFileSync(m.phones)), [KEY]);
  assert.deepEqual(m.job({ offline: true }).said, ['ready=true'], 'the next check-in knows the phone even without the KVM');
});

test('on a new Mac without a paired phone the job runs and setup says how to add one', (t) => {
  const m = mac(t), r = m.run(installHouse, { noPhone: true });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.ok(r.all.some((x) => x.launchctl === 'bootstrap'));
  assert.match(r.stdout, /no KVM has your iPhone yet: .*allow notifications/);
  assert.doesNotMatch(r.stdout, /your iPhone hears/);
  assert.equal(JSON.parse(fs.readFileSync(m.config)).fleet.house, 'on');
  assert.deepEqual(r.said, []);
  m.job();
  assert.deepEqual(m.job({ offline: true }).said, ['ready=true'], 'a phone added later is saved without reinstalling');
});

test('reinstalling keeps the chosen name and upgrades a phone saved by an older KVM', (t) => {
  const m = mac(t, { name: 'Studio' });
  fs.writeFileSync(m.phones, JSON.stringify([KEY.split('.')[0]]));
  const r = m.run(installHouse);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(m.config)).fleet, { ...on, agent: 'ferry' });
  assert.deepEqual(JSON.parse(fs.readFileSync(m.phones)), [KEY]);
  assert.deepEqual(r.said, ['ready=true']);
});

test('a failed or held minute job promises neither check-ins nor iPhone alerts', (t) => {
  const failed = mac(t).run(installHouse, { failLoad: true }), held = mac(t, on).run(installHouse, { off: true });
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /launchctl would not load .*bootstrap refused/);
  for (const r of [failed, held]) {
    assert.doesNotMatch(r.stdout, /checks in every minute|will check in for the house|your iPhone hears/);
    assert.deepEqual(r.said, []);
  }
  assert.match(held.stdout, /off on purpose/);
});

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

test('no check-in starts a cleaner: a new Mac and one already joined only say that nothing cleans the disk', (t) => {
  const SWEEP = 'bot.ouro.housesitter.build-sweep', none = "nothing cleans this Mac's disk by itself: run housesitter doctor on it";
  const fresh = mac(t), joined = mac(t, { name: 'Studio' });
  for (const [m, r] of [[fresh, fresh.run(['--install', '--kind', 'personal'])], [fresh, fresh.job()], [joined, joined.job()], [joined, joined.run(['--install'])], [joined, joined.job()]]) {
    assert.ok(r.all.find((x) => x.page).problems.includes(none), r.stderr);
    const changes = r.all.filter((x) => x.launchctl && !x.launchctl.startsWith('print'));
    assert.ok(changes.every((x) => x.what.includes(LABEL)), JSON.stringify(changes));
    const jobs = path.dirname(m.plist);
    assert.deepEqual(fs.existsSync(jobs) ? fs.readdirSync(jobs).filter((f) => f !== `${LABEL}.plist`) : [], []);
  }
  fs.writeFileSync(joined.config, JSON.stringify({ macs: {}, fleet: { name: 'Studio' }, launchd_disabled: [SWEEP] }));
  assert.ok(!joined.job().all.find((x) => x.page).problems.includes(none), 'switched off on purpose is not a fault');
});
