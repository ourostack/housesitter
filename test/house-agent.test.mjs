// The real `fleet check-in` against a made-up launchd, Tailscale, KVM, agent and Worker: who reports a copy, and who retires it.
import './setup.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { agentPlist } from '../src/recovery.mjs';
import { currentLink, programArgs } from '../src/deploy.mjs';

const LABEL = 'bot.ouro.housesitter.check-in', KEY = `${'a'.repeat(64)}.${'b'.repeat(32)}.${'c'.repeat(64)}`;
const SWEEP = 'bot.ouro.housesitter.build-sweep', FULL = 'bot.ouro.housesitter.disk-prune';
const loader = `
  import child from 'node:child_process';
  import fs from 'node:fs';
  import { syncBuiltinESMExports } from 'node:module';
  const made = JSON.parse(process.env.MADE_UP), exists = fs.existsSync, note = (x) => fs.appendFileSync(process.env.SEEN, JSON.stringify(x) + '\\n');
  if (made.scheduledEnv) {
    delete process.env.HOUSESITTER_CONFIG;
    Object.assign(process.env, made.scheduledEnv);
  }
  if (made.prompt) process.env.HOUSESITTER_OURO = '/fake/ouro';
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  Object.defineProperty(process, 'ppid', { get: () => made.launchd ? 1 : 4242 });
  fs.existsSync = (f) => String(f).endsWith('/tailscale') ? f === '/usr/local/bin/tailscale'
    : f === '/Library/LaunchDaemons/bot.ouro.housesitter.spotlight.plist' ? !!made.spotlight : exists(f);
  fs.statfsSync = () => ({ bavail: 100000000, bsize: 4096 });
  const loaded = new Set(fs.readdirSync(process.env.HOME + '/Library/LaunchAgents').map(f => f.slice(0, -6)));
  if (made.unloaded) loaded.delete(made.unloaded);
  const launchctl = ([op, target, file]) => {
    const label = file ? file.split('/').pop().slice(0, -6) : target.split('/').pop();
    note({ launchctl: op, label });
    if (op === 'print-disabled') return { status: made.unknown ? 1 : 0, stdout: 'disabled services = {\\n' + (made.off ? '"' + made.off + '" => disabled' : '') + '\\n}' };
    if (op === 'bootout' && made.stuck === label) return { status: 5, stderr: 'still running' };
    if (op === 'bootout') loaded.delete(label);
    if (op === 'bootstrap' && made.failed !== label) loaded.add(label);
    if (op === 'print' && !loaded.has(label)) return { status: 113, stdout: '' };
    if (op === 'print' && made.starting === label) {
      if (made.startsLater) made.starting = null;
      return { status: 0, stdout: '\\tstate = xpcproxy\\n\\truns = 1\\n\\tlast exit code = (never exited)\\n' };
    }
    return { status: 0, stdout: '\\tstate = not running\\n\\truns = 3\\n\\tlast exit code = ' + (label === made.badRun ? 1 : 0) + '\\n' };
  };
  child.spawnSync = (file, args) => {
    if (file === '/bin/launchctl') return launchctl(args);
    if (made.unavailable && file.endsWith('/ouro-v2')) return { status: 1, stdout: '' };
    if (made.vanish && file.endsWith('/tailscale')) {
      made.vanish = false;
      fs.renameSync(process.env.HOUSESITTER_CONFIG, process.env.HOUSESITTER_CONFIG + '.kept');
    }
    if (file === '/usr/bin/sudo') note({ spotlight: args.at(-2) ? 'install' : 'remove' });
    if (file === '/usr/bin/pmset') return { status: 0, stdout: made.sleeps ? 'InternalBattery-0' : '' };
    if (file === '/usr/bin/profiles') return { status: 0, stdout: made.unsaid ? '' : 'MDM enrollment: No' };
    if (file.endsWith('/tailscale')) return made.offline ? { status: 1 } : { status: 0, stdout: JSON.stringify({ Peer: { a: { DNSName: 'desk.example.ts.net.', Tags: ['tag:kvm'], Online: true } } }) };
    if (file.endsWith('/ouro-v2')) return { status: 0, stdout: JSON.stringify({ data: { agent: args[2].toLowerCase(), ready: true, daemon_running: true } }) };
    if (file === '/usr/bin/sudo') return { status: 0 };
    return { status: 1, stdout: '', stderr: 'made up' };
  };
  child.execFile = (file, args, opts, done) => {
    if (made.prompt && file === '/usr/bin/osascript') return done(null, JSON.stringify([{ owner: 'CoreServicesUIAgent', id: 7, width: 400 }]), '');
    if (file === '/fake/ouro') note({ alerted: args[0] });
    const r = file === '/bin/launchctl' ? launchctl(args) : { status: 0, stdout: '[]' };
    done(r.status ? { code: r.status } : null, r.stdout || '', r.stderr || '');
  };
  syncBuiltinESMExports();
  globalThis.fetch = async (url, opts) => {
    if (url.endsWith(':8443/api/macs')) return Response.json({ macs: [] });
    if (url.endsWith(':8443/api/check-in')) { const b = JSON.parse(opts.body); note({ page: b.gone ? 'gone' : 'on', body: b }); return Response.json({ ok: true, house: b.house ? ['${KEY}'] : undefined }); }
    if (!url.includes('/here/')) throw new Error('unexpected request');
    note({ here: opts.body ? JSON.parse(opts.body) : null });
    return made.worker === 'down' ? Response.json({}, { status: 503 }) : Response.json({ watched: true });
  };`;

function mac(t, fleet) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-house-agent-')), config = path.join(dir, 'config.json'), seen = path.join(dir, 'seen');
  const agents = path.join(dir, 'Library', 'LaunchAgents'), plist = (label) => path.join(agents, `${label}.plist`);
  fs.mkdirSync(agents, { recursive: true });
  const set = (f, launchd_disabled) => fs.writeFileSync(config, JSON.stringify({ macs: {}, fleet: f, launchd_disabled }));
  set(fleet);
  fs.writeFileSync(path.join(dir, 'house.json'), JSON.stringify([KEY]));
  const run = (args, { job = false, launchd = job, ...made } = {}) => {
    fs.writeFileSync(seen, '');
    const r = spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(loader)}`, fileURLToPath(new URL('../bin/housesitter.mjs', import.meta.url)), 'fleet', 'check-in', ...args], {
      encoding: 'utf8', timeout: 60000, env: { ...process.env, HOME: dir, HOUSESITTER_CONFIG: config, XPC_SERVICE_NAME: job ? LABEL : '0', SEEN: seen, MADE_UP: JSON.stringify({ ...made, launchd }), NO_COLOR: '1' },
    });
    const all = fs.readFileSync(seen, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    return { ...r, all, body: all.find((x) => x.page)?.body, said: all.filter((x) => x.here).map(({ here }) => here.gone ? 'gone' : `ready=${here.ready}`), tags: all.filter((x) => x.here).map(({ here }) => here.agent) };
  };
  const command = (args, made = {}, service = '0') => spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(loader)}`, fileURLToPath(new URL('../bin/housesitter.mjs', import.meta.url)), ...args], {
    encoding: 'utf8', timeout: 30000, env: { ...process.env, HOME: dir, HOUSESITTER_CONFIG: config, XPC_SERVICE_NAME: service, SEEN: seen, MADE_UP: JSON.stringify({ launchd: service !== '0', ...made }), NO_COLOR: '1' },
  });
  const doctor = (...args) => command(['doctor', ...args]);
  const live = currentLink('housesitter', dir);
  const enrolled = () => {
    fs.mkdirSync(path.dirname(live), { recursive: true });
    fs.writeFileSync(plist(LABEL), agentPlist({ label: LABEL, program: [process.execPath, path.join(live, 'bin/housesitter.mjs'), 'fleet', 'check-in', '--quiet'], env: { HOUSESITTER_CONFIG: config }, every: 60, log: 'check-in.log' }));
    fs.symlinkSync(path.resolve(import.meta.dirname, '..'), live);
  };
  return { set, run, dir, plist, live, enrolled, command, doctor, job: (made) => run(['--quiet'], { job: true, ...made }) };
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
  assert.deepEqual(m.run(install, { offline: true }).said, []);
  const held = m.run(install, { off: LABEL });
  assert.deepEqual(held.said, ['gone'], 'even a copy reported before the scheduled job first ran must retire');
  assert.deepEqual(held.tags, r.tags);
});

const work = { name: 'Studio', kind: 'work' };
const changed = (r, label) => r.all.filter((x) => x.label === label && ['bootout', 'bootstrap'].includes(x.launchctl));
const jobEnv = (file) => {
  const r = spawnSync('python3', ['-B', '-c', 'import json, plistlib, sys; print(json.dumps(plistlib.loads(sys.stdin.buffer.read())["EnvironmentVariables"]))'],
    { input: fs.readFileSync(file), encoding: 'utf8', timeout: 5000 });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
};

test('scheduled check-in retries a failed opt-out and never calls a stale sweep off', (t) => {
  const m = mac(t, work);
  m.run(['--install']);
  const old = jobEnv(m.plist(SWEEP));
  const file = path.join(m.dir, 'new.json');
  fs.writeFileSync(file, JSON.stringify({ fleet: work, launchd_disabled: [SWEEP] }));
  const failed = m.run(['--install'], { scheduledEnv: { HOUSESITTER_CONFIG: file }, stuck: SWEEP });
  assert.equal(failed.status, 1);
  const scheduledEnv = jobEnv(m.plist(LABEL));
  const stuck = m.job({ scheduledEnv, stuck: SWEEP });
  assert.match(stuck.body.problems.join(), /cleanup/);
  assert.equal(stuck.body.disk_cleanup_off, undefined);
  const doctor = JSON.parse(m.command(['doctor', '--json'], { scheduledEnv: {} }).stdout).disk_cleaner;
  assert.equal(stuck.body.problems[0], doctor.message);
  assert.notEqual(m.command(['--version'], { scheduledEnv: old }, SWEEP).status, 0, 'a harmless stand-in must not reach dispatch with the old config');
  const retry = m.job({ scheduledEnv });
  assert.deepEqual(changed(retry, SWEEP).map((x) => x.launchctl), ['bootout']);
  assert.equal(retry.body.disk_cleanup_off, true);
  assert.ok(!fs.existsSync(m.plist(SWEEP)));
});

test('a missing selected config cannot start cleanup or fall back to defaults', (t) => {
  const m = mac(t, work);
  m.set(work, [SWEEP]);
  m.run(['--install']);
  const scheduledEnv = jobEnv(m.plist(LABEL));
  fs.renameSync(scheduledEnv.HOUSESITTER_CONFIG, path.join(m.dir, 'kept.json'));
  const scheduled = m.job({ scheduledEnv });
  assert.ok(!fs.existsSync(m.plist(SWEEP)));
  assert.deepEqual(changed(scheduled, SWEEP), []);
  const doctor = m.command(['doctor', '--json'], { scheduledEnv: {} });
  assert.equal(JSON.parse(doctor.stdout).disk_cleaner.state, 'unknown');
  for (const label of [SWEEP, FULL]) {
    const blocked = m.command(['--version'], { scheduledEnv }, label);
    assert.equal(blocked.status, 1, blocked.stdout);
    assert.match(blocked.stderr, /config/i);
  }
  const again = m.run(['--install']);
  assert.equal(again.status, 1);
  assert.deepEqual(changed(again, SWEEP), []);
  const later = mac(t, work);
  later.set(work, [SWEEP]);
  const vanished = later.run(['--install', '--as', 'Studio'], { vanish: true });
  assert.equal(vanished.status, 1);
  assert.ok(!fs.existsSync(path.join(later.dir, 'config.json')), 'do not replace a missing policy with the new fleet settings');
  assert.ok(!fs.existsSync(later.plist(SWEEP)));
});

test('full recovery retires only the fleet fallback even when check-in is held', (t) => {
  const install = ['restart-copilot', '--install-recovery', '--disk-prune', '--why', 'test: install the full cleaner', '--json'];
  const m = mac(t, work);
  m.run(['--install']);
  m.set(work, [LABEL]);
  const pending = m.command(install, { starting: FULL });
  assert.ok(fs.existsSync(m.plist(SWEEP)), pending.stderr);
  const skipped = m.command(['--version'], { scheduledEnv: jobEnv(m.plist(SWEEP)) }, SWEEP);
  assert.match(skipped.stdout, /build-sweep skipped/);
  assert.equal(m.command(install, { stuck: SWEEP }).status, 1);
  const handoff = m.command(['--version'], { scheduledEnv: jobEnv(m.plist(SWEEP)), badRun: FULL }, SWEEP);
  assert.match(handoff.stdout, /build-sweep skipped/, 'a full run with a failed retirement cannot allow two passes');
  const ready = m.command(install);
  assert.equal(ready.status, 0, ready.stderr);
  assert.ok(fs.existsSync(m.plist(FULL)));
  assert.ok(!fs.existsSync(m.plist(SWEEP)));
  const other = mac(t, work);
  fs.writeFileSync(other.plist(SWEEP), 'independent');
  assert.equal(other.command(install).status, 0);
  assert.equal(fs.readFileSync(other.plist(SWEEP), 'utf8'), 'independent');
});

test('a held reinstall retires the watched copy from the previous config and retries if offline', (t) => {
  const m = mac(t, on);
  m.run(['--install']);
  const [tag] = m.job().tags;
  const dir = path.join(m.dir, 'next');
  fs.mkdirSync(dir);
  const scheduledEnv = { HOUSESITTER_CONFIG: path.join(dir, 'config.json') };
  fs.writeFileSync(scheduledEnv.HOUSESITTER_CONFIG, JSON.stringify({ fleet: work, launchd_disabled: [LABEL, SWEEP] }));
  const down = m.run(['--install'], { scheduledEnv, worker: 'down' });
  assert.deepEqual(down.said, ['gone']);
  assert.equal(down.status, 1);
  assert.ok(!fs.existsSync(m.plist(SWEEP)));
  const retry = m.run(['--install'], { scheduledEnv });
  assert.deepEqual([retry.status, retry.said, retry.tags], [0, ['gone'], [tag]]);
  assert.deepEqual(m.run(['--install'], { scheduledEnv }).said, []);
});

test('active check-in finishes a previous watch retirement after the hold is lifted', (t) => {
  const m = mac(t, on);
  const [tag] = m.run(['--install']).tags;
  const dir = path.join(m.dir, 'next');
  fs.mkdirSync(dir);
  const config = path.join(dir, 'config.json');
  const scheduledEnv = { HOUSESITTER_CONFIG: config };
  fs.writeFileSync(config, JSON.stringify({ fleet: work, launchd_disabled: [LABEL, SWEEP] }));
  assert.equal(m.run(['--install'], { scheduledEnv, worker: 'down' }).status, 1);
  fs.writeFileSync(config, JSON.stringify({ fleet: work }));
  assert.deepEqual(m.run(['--install'], { scheduledEnv, worker: 'down' }).tags, [tag]);
  const retry = m.job({ scheduledEnv });
  assert.deepEqual([retry.said, retry.tags], [['gone'], [tag]]);
  assert.deepEqual(m.job({ scheduledEnv }).said, []);
});

test('changing to a fresh config directory keeps the same watched copy even if status is unavailable', (t) => {
  const m = mac(t, on);
  const [tag] = m.run(['--install']).tags;
  const dir = path.join(m.dir, 'other');
  fs.mkdirSync(dir);
  const config = path.join(dir, 'config.json');
  fs.writeFileSync(config, JSON.stringify({ fleet: on }));
  const scheduledEnv = { HOUSESITTER_CONFIG: config };
  const next = m.run(['--install'], { scheduledEnv, unavailable: true });
  assert.deepEqual(next.said, [], 'the KVM returned the same copy; never retire it when it cannot answer');
  assert.equal(JSON.parse(fs.readFileSync(path.join(m.dir, 'house-agent.json'))).on, null);
  assert.deepEqual(m.run(['--uninstall'], { scheduledEnv }).tags, [tag], 'the new directory now owns the watch');
});

test('a pending retirement survives a second config switch with no prior check-in plist', (t) => {
  const m = mac(t, on);
  const [tag] = m.run(['--install']).tags;
  const move = (name, held, worker) => {
    const dir = path.join(m.dir, name);
    fs.mkdirSync(dir);
    const config = path.join(dir, 'config.json');
    fs.writeFileSync(config, JSON.stringify({ fleet: work, launchd_disabled: held }));
    return m.run(['--install'], { scheduledEnv: { HOUSESITTER_CONFIG: config }, worker });
  };
  assert.equal(move('second', [LABEL, SWEEP], 'down').status, 1);
  assert.ok(!fs.existsSync(m.plist(LABEL)));
  const later = move('third', [], 'up');
  assert.deepEqual([later.status, later.said, later.tags], [0, ['gone'], [tag]]);
});

test('a disabled but still-loaded independent cleaner is not a confirmed opt-out', (t) => {
  for (const label of [FULL, SWEEP]) {
    const m = mac(t, work);
    m.enrolled();
    fs.writeFileSync(m.plist(label), 'independent');
    const r = m.job({ off: label });
    assert.match(r.body.problems.join(), /still loaded/);
    assert.deepEqual(changed(r, label), []);
    assert.equal(m.job({ off: label, unloaded: label }).body.disk_cleanup_off, true);
  }
});

test('doctor in a normal shell reads the config selected by the installed check-in', (t) => {
  const m = mac(t, work);
  m.set(work, [SWEEP]);
  m.run(['--install']);
  const r = m.command(['doctor', '--json'], { scheduledEnv: {} });
  assert.equal(r.status, 0, r.stdout);
  assert.equal(JSON.parse(r.stdout).disk_cleaner.state, 'off');
  assert.doesNotMatch(r.stdout, /--install/);
});

test('scheduled check-in and its cleaner use the selected config, not the login shell', (t) => {
  const m = mac(t, work);
  const defaults = path.join(m.dir, '.config', 'housesitter');
  fs.mkdirSync(defaults, { recursive: true });
  fs.writeFileSync(path.join(defaults, 'config.json'), JSON.stringify({ fleet: work }));
  m.set(work, [SWEEP]);
  assert.equal(m.run(['--install']).status, 0);
  const scheduledEnv = jobEnv(m.plist(LABEL));
  const held = m.job({ scheduledEnv });
  assert.ok(!fs.existsSync(m.plist(SWEEP)), 'the login default would have enabled cleanup');
  assert.equal(held.body.disk_cleanup_off, true, held.stderr);
  m.set(work, []);
  m.job({ scheduledEnv });
  assert.equal(jobEnv(m.plist(SWEEP)).HOUSESITTER_CONFIG, path.join(m.dir, 'config.json'));
});

test('a later scheduled check-in retries an incomplete fleet bootstrap without overriding a hold', (t) => {
  const m = mac(t, work);
  m.enrolled();
  assert.match(m.job({ failed: SWEEP }).body.problems.join(), /not loaded/);
  m.set(work, [SWEEP]);
  assert.deepEqual(changed(m.job({ unloaded: SWEEP }), SWEEP), []);
  m.set(work, [FULL]);
  const held = m.job({ unloaded: SWEEP });
  assert.deepEqual(changed(held, SWEEP), []);
  assert.equal(held.body.disk_cleanup_off, true);
  assert.deepEqual(held.body.problems, []);
  m.set(work, []);
  assert.deepEqual(changed(m.job({ unloaded: SWEEP, off: SWEEP }), SWEEP), []);
  const retry = m.job({ unloaded: SWEEP });
  assert.deepEqual(changed(retry, SWEEP).map((x) => x.launchctl), ['bootstrap']);
  assert.deepEqual(retry.body.problems, []);
  assert.deepEqual(changed(m.job(), SWEEP), []);
});

test('reinstalling with a different config moves only the fleet sweep and respects the new opt-out', (t) => {
  const m = mac(t, work);
  const select = (file, held) => {
    const config = path.join(m.dir, file);
    fs.writeFileSync(config, JSON.stringify({ fleet: work, launchd_disabled: held }));
    return m.run(['--install'], { scheduledEnv: { HOUSESITTER_CONFIG: config } });
  };
  m.run(['--install']);
  const off = select('off.json', [SWEEP]);
  assert.equal(off.body.disk_cleanup_off, true);
  assert.deepEqual(changed(off, SWEEP).map((x) => x.launchctl), ['bootout']);
  assert.ok(!fs.existsSync(m.plist(SWEEP)));
  select('other.json', []);
  select('fresh & active.json', []);
  assert.equal(jobEnv(m.plist(SWEEP)).HOUSESITTER_CONFIG, path.join(m.dir, 'fresh & active.json'));
  assert.deepEqual(changed(select('fresh & active.json', []), SWEEP), []);
  const held = select('both-off.json', [LABEL, SWEEP]);
  assert.equal(held.body.disk_cleanup_off, true);
  for (const label of [LABEL, SWEEP]) {
    assert.deepEqual(changed(held, label).map((x) => x.launchctl), ['bootout']);
    assert.ok(!fs.existsSync(m.plist(label)), 'the previous config must not bring the cleaner back');
  }
});

test('a newly bootstrapped sweep has time to start before installation reports failure', (t) => {
  const m = mac(t, work);
  const r = m.run(['--install'], { starting: SWEEP, startsLater: true });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(r.body.problems, []);
  assert.deepEqual(changed(r, SWEEP).map((x) => x.launchctl), ['bootstrap']);
  for (const concurrent of [m.run(['--install'], { starting: SWEEP, startsLater: true }), m.job({ starting: SWEEP, startsLater: true })]) {
    assert.equal(concurrent.status, 0, concurrent.stdout);
    assert.deepEqual(concurrent.body.problems, []);
    assert.deepEqual(changed(concurrent, SWEEP), []);
  }
});

test('only the check-in launched at install sends and records an overdue prompt alert', (t) => {
  const m = mac(t, { ...work, tell: 'Ferry' });
  const file = path.join(m.dir, 'check-in-prompts.json');
  fs.writeFileSync(file, JSON.stringify([{ key: 'CoreServicesUIAgent 7', owner: 'CoreServicesUIAgent', at: new Date(Date.now() - 600000).toISOString() }]));
  const alerts = (r) => r.all.filter((x) => x.alerted === 'msg').length;
  assert.equal(alerts(m.run(['--install'], { prompt: true })), 0);
  assert.equal(alerts(m.job({ prompt: true })), 1);
  assert.equal(alerts(m.job({ prompt: true })), 0);
});

test('a full cleaner still in xpcproxy cannot retire the working fallback', (t) => {
  const m = mac(t, work);
  m.run(['--install']);
  fs.writeFileSync(m.plist(FULL), 'independent');
  assert.deepEqual(changed(m.job({ starting: FULL }), SWEEP), []);
  assert.ok(fs.existsSync(m.plist(SWEEP)));
  assert.deepEqual(changed(m.job(), SWEEP).map((x) => x.launchctl), ['bootout']);
  assert.match(m.job({ starting: FULL }).body.problems.join(), /not started/);
});

test('a disabled full cleaner never hides trouble with an independent sweep', (t) => {
  const m = mac(t, work);
  m.enrolled();
  m.set(work, [FULL]);
  fs.writeFileSync(m.plist(SWEEP), 'independent');
  for (const state of [{ badRun: SWEEP }, { unloaded: SWEEP }]) {
    const r = m.job(state);
    assert.match(r.body.problems.join(), /failed|not loaded/);
    assert.equal(r.body.disk_cleanup_off, undefined);
    assert.deepEqual(changed(r, SWEEP), []);
  }
});

test('a stuck cleaner still lets uninstall retire the watched copy, stop Spotlight and leave the page', (t) => {
  const m = mac(t, on);
  m.run(['--install']);
  m.job();
  const r = m.run(['--uninstall'], { stuck: SWEEP, spotlight: true });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /could not unload build-sweep/);
  assert.deepEqual(r.said, ['gone']);
  assert.ok(r.all.some((x) => x.spotlight === 'remove'));
  assert.equal(r.body.gone, true);
  assert.ok(fs.existsSync(m.plist(SWEEP)));
  const retry = m.run(['--uninstall', '--json'], { stuck: SWEEP });
  const result = JSON.parse(retry.stdout);
  assert.equal(retry.status, 1);
  assert.equal(result.ok, false);
  assert.match(result.message, /could not unload build-sweep/);
  assert.equal(result.disk_cleaner.fix, 'housesitter fleet check-in --uninstall');
});

test('before the disk fills, local doctor and the Mac page tell a missing cleaner from a deliberate opt-out', (t) => {
  const m = mac(t, work);
  m.enrolled();
  for (const off of [false, true]) {
    m.set(work, off ? [SWEEP] : []);
    const r = m.run([]), plain = m.doctor(), json = m.doctor('--json');
    assert.equal(plain.status, off ? 0 : 1, plain.stdout + plain.stderr);
    assert.equal(json.status, plain.status);
    const report = JSON.parse(json.stdout);
    assert.equal(report.disk_cleaner.state, off ? 'off' : 'missing');
    assert.match(plain.stdout, off ? /off on purpose/ : /nothing cleans.*disk.*fleet check-in --install/i);
    if (off) assert.doesNotMatch(plain.stdout, /--install/);
    assert.deepEqual(report.lines, plain.stdout.trim().split('\n'));
    assert.ok(!fs.existsSync(m.plist(SWEEP)), 'reading status never installs a job');
    const page = spawnSync('python3', ['-B', '-c', `
import json, page, sys
assert page.check_in(json.load(sys.stdin), "studio") is None
print(json.dumps(next(m for m in page.macs() if m["name"] == "Studio")))`], {
      cwd: path.resolve(import.meta.dirname, '../device'), env: { ...process.env, HOUSESITTER_HOME: m.dir }, input: JSON.stringify(r.body), encoding: 'utf8',
    });
    assert.equal(page.status, 0, page.stderr);
    const row = JSON.parse(page.stdout);
    assert.equal(row.note.toLowerCase(), `${report.disk_cleaner.message.toLowerCase()}.`);
    assert.doesNotMatch(row.note, /bot\.ouro|launchd|undefined|\.\.|`/);
    assert.equal(row.tone, off ? 'good' : 'warn');
  }
});

test('the first scheduled check-in on the updated release adds the missing job even offline, just once', (t) => {
  const m = mac(t, work);
  m.enrolled();
  const first = m.job({ offline: true });
  assert.ok(fs.existsSync(m.plist(SWEEP)), first.stderr);
  const text = fs.readFileSync(m.plist(SWEEP), 'utf8');
  assert.deepEqual(programArgs(text).slice(1), [path.join(m.live, 'bin/housesitter.mjs'), 'build-sweep', '--if-due', '--quiet']);
  assert.match(text, /StartInterval<\/key><integer>600/);
  assert.equal(changed(first, SWEEP).filter((x) => x.launchctl === 'bootstrap').length, 1);
  const again = m.job();
  assert.deepEqual([again.body.problems, changed(again, SWEEP)], [[], []]);
  assert.equal(m.doctor().status, 0);
});

test('joining installs just one cleaner and leaving removes only the fleet copy, even offline', (t) => {
  const m = mac(t, work);
  const joined = m.run(['--install']);
  assert.equal(joined.status, 0, joined.stderr);
  assert.ok(fs.existsSync(m.plist(SWEEP)));
  assert.deepEqual(joined.body.problems, []);
  assert.deepEqual(changed(m.run(['--install']), SWEEP), []);
  const stuck = m.run(['--uninstall'], { stuck: SWEEP });
  assert.equal(stuck.status, 1);
  assert.match(stuck.stderr, /could not unload build-sweep/);
  assert.ok(fs.existsSync(m.plist(SWEEP)), 'keep the ownership mark so removal can be retried');
  m.run(['--uninstall'], { offline: true });
  assert.ok(!fs.existsSync(m.plist(SWEEP)) && !fs.existsSync(m.plist(LABEL)));
  for (const label of [FULL, SWEEP]) {
    const own = mac(t, work);
    fs.writeFileSync(own.plist(label), 'independent');
    for (const args of [['--install'], ['--uninstall']]) {
      const r = own.run(args);
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(changed(r, label), []);
      assert.equal(fs.readFileSync(own.plist(label), 'utf8'), 'independent');
      if (label === FULL) assert.ok(!fs.existsSync(own.plist(SWEEP)));
    }
  }
});

test('updating and reinstalling respect config and launchctl holds, and an unreadable list is not permission', (t) => {
  for (const label of [SWEEP, FULL]) {
    const m = mac(t, work);
    m.enrolled();
    m.set(work, [label]);
    for (const r of [m.job(), m.run(['--install'])]) {
      assert.equal(r.body.disk_cleanup_off, true);
      assert.deepEqual(r.body.problems, []);
      assert.ok(!fs.existsSync(m.plist(SWEEP)));
      assert.deepEqual(changed(r, SWEEP), []);
    }
  }
  const m = mac(t, work);
  m.enrolled();
  assert.equal(m.job({ off: SWEEP }).body.disk_cleanup_off, true);
  assert.match(m.job({ unknown: true }).body.problems.join(), /couldn't verify disk cleanup/);
  assert.ok(!fs.existsSync(m.plist(SWEEP)));
});

test('a loaded job matters, not just a plist; a full cleaner takes over from the fleet job', (t) => {
  const m = mac(t, work);
  const failed = m.run(['--install'], { failed: SWEEP });
  assert.equal(failed.status, 1);
  assert.match(failed.body.problems.join(), /not loaded|could not start/);
  const retry = m.run(['--install'], { unloaded: SWEEP });
  assert.equal(retry.status, 0);
  assert.ok(changed(retry, SWEEP).some((x) => x.launchctl === 'bootstrap'));
  assert.match(m.job({ badRun: SWEEP }).body.problems.join(), /failed/);
  fs.writeFileSync(m.plist(FULL), 'independent');
  const full = m.job();
  assert.deepEqual(full.body.problems, []);
  assert.ok(!fs.existsSync(m.plist(SWEEP)));
  assert.match(m.job({ unloaded: FULL }).body.problems.join(), /not loaded/);
  assert.ok(!fs.existsSync(m.plist(SWEEP)));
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
