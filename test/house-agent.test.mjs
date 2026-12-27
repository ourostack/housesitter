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
  fs.existsSync = (f) => String(f).endsWith('/tailscale') ? f === '/usr/local/bin/tailscale' : String(f).endsWith('housesitter.spotlight.plist') || exists(f);
  fs.statfsSync = () => ({ blocks: 1000, bavail: made.free ?? 650, bsize: 2 ** 30 });
  if (made.minute != null) Date.now = () => 1800000000000 + made.minute * 60000;
  if (made.noSpace) fs.renameSync = () => { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); };
  const lstat = fs.lstatSync;
  fs.lstatSync = (p, opts) => {
    if (['/private/tmp', '/opt', '/Applications', process.env.TMPDIR].includes(p)) return undefined;
    if (made.unreadable && p === process.env.HOME + '/code') throw Object.assign(new Error('unreadable'), { code: 'EIO' });
    return lstat(p, opts);
  };
  if (made.minute != null && !made.noSpace) for (const op of ['rmSync', 'rmdirSync', 'unlinkSync']) fs[op] = (p) => {
    if (!exists(p)) throw Object.assign(new Error('already moved'), { code: 'ENOENT' });
    note({ deleted: op }); throw new Error('no removal in a check-in');
  };
  child.spawnSync = (file, args, opts) => {
    if (file === '/bin/launchctl' && args[0] === 'print') return { status: 0, stdout: '' };
    if (args.includes('/usr/bin/du') || file === '/usr/bin/du') {
      const folder = args.at(-1).replace(process.env.HOME, '~');
      note({ measured: folder, timeout: opts.timeout });
      const size = made.folders?.[folder];
      return size == null ? { status: 1, stdout: '' } : { status: 0, stdout: size * 2 ** 20 + '\\t' + folder + '\\n' };
    }
    if (file === '/usr/bin/pmset') return { status: 0, stdout: made.sleeps ? 'InternalBattery-0' : '' };
    if (file === '/usr/bin/profiles') return { status: 0, stdout: made.unsaid ? '' : 'MDM enrollment: No' };
    if (file.endsWith('/tailscale')) return made.offline ? { status: 1 } : { status: 0, stdout: JSON.stringify({ Peer: { a: { DNSName: 'desk.example.ts.net.', Tags: ['tag:kvm'], Online: true } } }) };
    if (file.endsWith('/ouro-v2')) return ['ferry', 'gull'].includes(args[2]) ? { status: 0, stdout: JSON.stringify({ data: { agent: args[2], ready: true, daemon_running: true } }) } : { status: 1, stdout: '{"ok":false}' }; // a running agent answers only to its own spelling
    if (file === '/usr/bin/sudo') return { status: 0 };
    return { status: 1, stdout: '', stderr: 'made up' };
  };
  const exec = child.execFile;
  child.execFile = (file, args, opts, done) => {
    if (file === process.env.HOUSESITTER_OURO) return exec(file, args, opts, done);
    if (file === '/usr/bin/osascript') return done(null, '[]', '');
    note({ launchctl: args[0] }); done(null, made.off ? '"${LABEL}" => disabled' : '', '');
  };
  syncBuiltinESMExports();
  globalThis.fetch = async (url, opts) => {
    if (url.endsWith(':8443/api/macs')) return Response.json({ macs: [] });
    if (url.endsWith(':8443/api/check-in')) { const b = JSON.parse(opts.body); note({ page: b.gone ? 'gone' : 'on', record: b }); return Response.json({ ok: true, house: b.house ? ['${KEY}'] : undefined }); }
    if (!url.includes('/here/')) { note({ unexpected: url }); throw new Error('unexpected request'); }
    note({ here: opts.body ? JSON.parse(opts.body) : null });
    return made.worker === 'down' ? Response.json({}, { status: 503 }) : Response.json({ watched: true });
  };`;

function mac(t, fleet, configFields = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-house-agent-')), config = path.join(dir, 'config.json'), seen = path.join(dir, 'seen');
  const set = (f) => fs.writeFileSync(config, JSON.stringify({ macs: {}, ...configFields, fleet: f }));
  set(fleet);
  fs.writeFileSync(path.join(dir, 'house.json'), JSON.stringify([KEY]));
  for (const agent of ['ferry', 'gull']) fs.mkdirSync(path.join(dir, 'AgentBundles', `${agent}.ouro`), { recursive: true });
  const ouro = path.join(dir, 'ouro.cjs');
  fs.writeFileSync(ouro, `#!${process.execPath}
    const [cmd, to, agent, why, reason, text] = process.argv.slice(2);
    if (cmd !== 'msg' || to !== '--to' || why !== '--why' || !reason || !text) process.exit(2);
    if (JSON.parse(process.env.MADE_UP).refuse) process.exit(1);
    require('node:fs').appendFileSync(process.env.SEEN, JSON.stringify({ agent, text }) + '\\n');
  `, { mode: 0o700 });
  const run = (args, { job = false, launchd = job, ...made } = {}) => {
    for (const folder of Object.keys(made.folders || {})) fs.mkdirSync(path.join(dir, folder.slice(2)), { recursive: true });
    fs.writeFileSync(seen, '');
    const r = spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(loader)}`, fileURLToPath(new URL('../bin/housesitter.mjs', import.meta.url)), 'fleet', 'check-in', ...args], {
      encoding: 'utf8', timeout: 60000, env: { ...process.env, HOME: dir, HOUSESITTER_CONFIG: config, HOUSESITTER_OURO: ouro, XPC_SERVICE_NAME: job ? LABEL : '0', SEEN: seen, MADE_UP: JSON.stringify({ ...made, launchd }), NO_COLOR: '1' },
    });
    const all = fs.readFileSync(seen, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    return { ...r, all, said: all.filter((x) => x.here).map(({ here }) => here.gone ? 'gone' : `ready=${here.ready}`), tags: all.filter((x) => x.here).map(({ here }) => here.agent) };
  };
  return { dir, set, run, job: (made) => run(['--quiet'], { job: true, ...made }) };
}
const on = { name: 'Studio', kind: 'personal', agent: 'Ferry', house: 'on' };

for (const disabled of [false, true]) test(`only this Mac's agent hears once per disk warning, cleaner ${disabled ? 'off' : 'absent'}`, (t) => {
  const cfg = disabled ? { agent: 'gull', launchd_disabled: ['bot.ouro.housesitter.disk-prune', 'bot.ouro.housesitter.build-sweep'], disk_prune: { floor_gib: 310 } } : {};
  const m = mac(t, disabled ? { ...on, agent: 'Gull' } : { ...on, tell: 'ferry' }, cfg);
  const floor = disabled ? 310 : 200;
  const tick = (minute, free, growth, expected) => {
    const folders = { '~/archive': 300, '~/other': 17, '~/tools': 16, '~/bundles': 1 + growth, '~/Documents': 5 };
    const r = m.job({ minute, free, folders });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stderr, '');
    assert.deepEqual(r.said, ['ready=true']);
    assert.deepEqual(r.all.find((x) => x.page).record.problems, []);
    assert.doesNotMatch(JSON.stringify(r.all.filter((x) => x.page || x.here)), /disk|GiB|archive|bundles/i);
    assert.ok(!r.all.some((x) => x.deleted || x.unexpected || x.launchctl || x.measured === '~/Documents'));
    const walks = r.all.filter((x) => x.measured);
    assert.equal(walks.length > 0, minute === 0 || expected);
    assert.ok(walks.every((x) => x.timeout > 0 && x.timeout <= 2000));
    const messages = r.all.filter((x) => x.agent);
    assert.deepEqual(messages.map((x) => x.agent), expected ? [disabled ? 'gull' : 'ferry'] : []);
    return messages[0]?.text;
  };
  tick(0, 650, 0, false);
  const fast = tick(60, 400, 12, true);
  assert.match(fast, /400\.0 GiB free/);
  assert.match(fast, /250\.0 GiB in 60 min/);
  assert.match(fast, /~\/archive.*300\.0 GiB/);
  assert.match(fast, /~\/bundles.*13\.0 GiB.*\+12\.0 GiB/);
  tick(61, 395, 13, false);
  tick(240, floor, 13, false);
  const low = tick(241, floor - 1, 14, true);
  assert.ok(low.includes(`below the ${floor}.0 GiB`), low);
  assert.match(low, /1\.0 GiB in 1 min/);
  tick(242, floor - 2, 15, false);
  tick(480, 12, 16, false);
  assert.doesNotMatch(fs.readFileSync(path.join(m.dir, 'Library/Caches/housesitter/restart-copilot/told.log'), 'utf8'), /archive|bundles/);
});

test('a rolling drop and crossing together retry once offline, then rearm after recovery', (t) => {
  const m = mac(t, { ...on, tell: 'ferry' });
  const tick = (minute, free, refuse = false) => {
    const r = m.job({ minute, free, refuse, offline: true, folders: { '~/cache\n"old"': 90 } });
    assert.match(r.stderr, /Tailscale is not answering/);
    if (refuse) assert.match(r.stderr, /will retry/);
    if (minute === 3) assert.ok(!r.all.some((x) => x.measured), 'retry uses the recent measurements');
    return r.all.filter((x) => x.agent).map((x) => x.text);
  };
  assert.deepEqual(tick(0, 249), []);
  assert.deepEqual(tick(1, 220), []);
  assert.deepEqual(tick(2, 199, true), []);
  const retry = tick(3, 198);
  assert.equal(retry.length, 1);
  assert.match(retry[0], /below the 200\.0 GiB cleaning floor.*Lost 50\.0 GiB in 2 min/);
  assert.ok(retry[0].includes('~/cache \\"old\\"'));
  assert.match(retry[0], /Some folders could not be measured/);
  assert.deepEqual(tick(4, 190), []);
  assert.deepEqual(tick(5, 300), []);
  assert.equal(tick(6, 190).length, 1);
});

test('a delayed retry keeps the original growth and rate; a bad folder or linked parent cannot silence it', (t) => {
  const m = mac(t, { ...on, tell: 'ferry' });
  fs.symlinkSync('Documents', path.join(m.dir, '.copilot'));
  const run = (minute, free, refuse = false) => m.job({ minute, free, refuse, unreadable: true,
    folders: { '~/Documents/private': 240, '~/archive': 200, '~/other': 50, '~/tools': 30, '~/growing': minute ? 21 : 1 } });
  const before = run(0, 650), pending = run(60, 400, true), retry = run(66, 398);
  assert.match(pending.stderr, /will retry/);
  assert.ok(![before, pending, retry].some((r) => r.all.some((x) => /Documents|\.copilot/.test(x.measured))));
  assert.ok(!retry.all.some((x) => x.measured));
  const messages = retry.all.filter((x) => x.agent);
  assert.equal(messages.length, 1);
  assert.match(messages[0].text, /398\.0 GiB free.*Lost 250\.0 GiB in 60 min.*~\/growing.*\+20\.0 GiB/);
  assert.ok(!run(67, 395).all.some((x) => x.agent));
});

test('a display name alone gets no private measurements; the usual low-space problem remains', (t) => {
  const m = mac(t, on);
  const r = m.job({ minute: 0, free: 10 });
  assert.ok(!r.all.some((x) => x.agent || x.measured));
  assert.deepEqual(r.all.find((x) => x.page).record.problems, ['disk 11 GB free, below 20 GB']);
});

test('a first reading under the floor waits for durable deduplication, even without folder sizes', (t) => {
  const m = mac(t, { ...on, tell: 'ferry' });
  const full = m.job({ minute: 0, free: 10, noSpace: true });
  assert.match(full.stderr, /disk full.*try again/);
  assert.ok(!full.all.some((x) => x.agent));
  const messages = m.job({ minute: 1, free: 10 }).all.filter((x) => x.agent);
  assert.equal(messages.length, 1);
  assert.match(messages[0].text, /below the 200\.0 GiB.*No earlier reading.*Folder sizes were unavailable/);
  assert.ok(!m.job({ minute: 2, free: 9 }).all.some((x) => x.agent));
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
