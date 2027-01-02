// `housesitter doctor` and `housesitter demo`: what they say, from a sitter's status and from the real evening's frames.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { adminFacts, buildDoctor, renderDoctor, signingFacts } from '../src/doctor.mjs';
import { loadEvening, renderEvening, replay } from '../src/evening.mjs';
import { glimpse, painter, width } from '../src/paint.mjs';
import { promptMatch } from '../src/frames.mjs';
import { describeStatus, sitterClient } from '../src/sitter.mjs';
import { alertFacts, localChecks, startupFacts, targetKvm } from '../src/kvm-alerts.mjs';

const NOW = Date.UTC(2026, 10, 9, 2, 31);
const KVM = { model: 'GL.iNet Comet (GLKVM)', version: '4.82', via: 'home LAN (fallback)', video: { online: true, resolution: '2560x1440' }, hid: { keyboard_online: true } };
const status = (over = {}) => ({
  v: 1, sitter: '0.1.0', at: NOW - 9000, state: 'healthy', since: NOW - 120000, interval_sec: 60, password: 'verified',
  obs: { screen: 'desktop', eyes: 'frame', answers: true, clock_ticking: true }, can: { plug: true }, secrets: { mac: true },
  prompt: { taught: 1, match: 0, visible: false }, budgets: { unlock_since_desktop: [0, 2], unlock_hour: [1, 3], unlock_hour_frees_at: NOW + 600000, cycles_day: [0, 3], blocked: null },
  glimpse: { w: 2, h: 2, rgb: Buffer.from([255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255]).toString('base64') }, recent: [], last_incident: null, ...over,
});
const plain = (m) => renderDoctor(m, { color: false, now: NOW });

test('both status views show what happened to tailscaled without a tailnet or outbox reply', () => {
  for (const [state, result] of [['running', 'started'], ['stopped', 'start failed'], ['unknown', 'could not verify start']]) {
    const st = status({ tailscaled: { state, last_start: { at: NOW - 60000, result } } });
    const rendered = plain(buildDoctor({ name: 'studio', sit: { status: st, via: 'ssh 192.168.1.50 (fallback)' }, now: NOW }));
    assert.match(rendered, /via ssh 192\.168\.1\.50 \(fallback\)/);
    for (const text of [describeStatus('studio', st, NOW), rendered]) {
      assert.match(text, new RegExp(`tailscaled: ${state}.*${result}.*60 s ago`));
    }
  }
  const unavailable = status({ tailscaled: { state: 'init script unavailable' } });
  assert.match(describeStatus('studio', unavailable, NOW), /tailscaled: init script unavailable/);
  assert.match(plain(buildDoctor({ name: 'studio', sit: { status: unavailable }, now: NOW })), /tailscaled: init script unavailable/);
});

test('tailscaled check age survives a newer status and is distinct from the start and KVM reachability', () => {
  const st = status({ tailscaled: { state: 'running', checked_at: NOW - 300000, last_start: { at: NOW - 900000, result: 'started' } } });
  const render = () => plain(buildDoctor({ name: 'studio', kvm: { error: 'unavailable' }, sit: { status: st, via: 'outbox (GitHub)' }, now: NOW }));
  assert.match(render(), /not reached: unavailable/);
  for (const text of [describeStatus('studio', st, NOW), render()]) {
    assert.match(text, /tailscaled: running.*checked 5 min ago.*started 15 min ago/);
  }
  delete st.tailscaled.checked_at;
  for (const text of [describeStatus('studio', st, NOW), render()]) {
    assert.match(text, /tailscaled: .*running.*check time unknown/);
    assert.doesNotMatch(text, /checked 9 s ago/);
  }
});

test('uncolored status names the sitter read route separately from the KVM connection', () => {
  for (const via of ['ssh kvm.example.ts.net', 'outbox (GitHub)', 'ssh 192.168.1.50 (fallback)']) {
    const text = plain(buildDoctor({ name: 'studio', kvm: KVM, sit: { status: status(), via }, now: NOW }));
    assert.ok(text.split('\n').some((line) => line.includes('studio') && line.includes(`via ${via}`)), via);
    assert.match(text, /kvmd 4\.82 · via home LAN/);
  }
});

test('KVM memory kills identify processes, while only fresh replies show Housesitter answered', async () => {
  const kills = [
    { uptime_ms: 12000, at: NOW - 660000, pid: 42, process: 'node' },
    { uptime_ms: 652000, at: NOW - 20000, pid: 81, process: 'node' },
  ];
  const copy = status({ oom: { kills, checked_at: NOW - 9000, agent_response: 'replied' },
    agent: { checked_at: NOW - 10000, pending: 0, daemon: true, last_reply_created_at: NOW - 15000, last_reply_at: NOW - 14000 } });
  const gh = { get: async () => ({ body: { files: { 'studio.sitter.json': { content: JSON.stringify(copy) } } } }) };
  const report = async (now, response, message) => {
    const sit = await sitterClient({ name: 'studio', outbox: { gist: 'fake' } }, { deps: { gh, now: () => now } }).status();
    assert.equal(sit.status.oom.agent_response, response);
    for (const text of [describeStatus('studio', sit.status, now), plain(buildDoctor({ name: 'studio', sit, now }))]) {
      assert.match(text, /out of memory.*node \(PID 42\).*2026-11-09 02:20:00 UTC/);
      assert.match(text, /out of memory.*node \(PID 81\).*2026-11-09 02:30:40 UTC/);
      assert.match(text, /service unknown/);
      assert.doesNotMatch(text, /killed Housesitter|Housesitter restarted|killed.*daemon/);
      assert.match(text, message);
    }
  };
  await report(NOW, 'replied', /Housesitter replied 15 s ago, after the last recorded kill/);
  await report(NOW + 240000, 'unknown', /Housesitter.*current response unknown.*last reply 4 min ago/);
  Object.assign(copy.agent, { pending: 1, oldest_at: NOW - 720000 });
  await report(NOW, 'stalled', /Housesitter.*overdue/);
  delete copy.agent;
  await report(NOW, 'unknown', /Housesitter.*current response unknown/);
});

test('status distinguishes a missing kernel log from a clean check and handles an unset KVM clock', () => {
  const show = (oom) => describeStatus('studio', status({ oom }), NOW);
  assert.doesNotMatch(show({ kills: [], checked_at: NOW }), /out of memory|kernel log/i);
  assert.match(show({ error: 'kernel log unavailable', kills: [] }), /kernel log unavailable/);
  assert.match(show({ kills: [{ process: 'worker', pid: 87, at: null, uptime_ms: 17000 }] }), /worker \(PID 87\).*17 s after boot/);
});

test('status and doctor show overdue replies with processes up, and distinguish a stale copy from idle', async () => {
  const agent = { checked_at: NOW - 10000, pending: 2, oldest_at: NOW - 900000, daemon: true, watcher: true, last_reply_at: NOW - 60000 };
  let copy = status({ agent });
  const gh = { get: async () => ({ body: { files: { 'studio.sitter.json': { content: JSON.stringify(copy) } } } }) };
  const client = sitterClient({ name: 'studio', outbox: { gist: 'fake' } }, { deps: { gh, now: () => NOW } });
  const report = async (state, text) => {
    const sit = await client.status();
    assert.equal(sit.status.agent.state, state);
    assert.match(describeStatus('studio', sit.status, NOW), text);
    const model = buildDoctor({ name: 'studio', sit, now: NOW });
    assert.match(plain(model), text);
    assert.equal(model.agentBlocked, state === 'stalled' || state === 'stale');
  };
  await report('stalled', /2 unanswered/);
  copy = status({ agent: { ...agent, pending: 0, oldest_at: null } });
  await report('idle', /no replies due/);
  copy.at -= 300000;
  copy.agent.checked_at -= 300000;
  await report('stale', /reply status is stale/);
});

test('doctor says when the agent on the KVM stays in memory while idle, and what stops it', () => {
  const said = (stops_idle) => plain(buildDoctor({ name: 'mini', kvm: KVM, sit: { status: status({ agent: { checked_at: NOW, pending: 0, stops_idle } }) }, now: NOW }));
  assert.match(said(false), /stays in memory when idle[\s\S]*--worker-idle-minutes 10/);
  for (const fine of [true, null, undefined]) assert.doesNotMatch(said(fine), /idle-minutes/);
});

test('doctor: a healthy, set-up Mac has nothing to do', () => {
  const m = buildDoctor({ name: 'mini', mac: { notify: { kind: 'ntfy' }, heartbeat: { url: 'x' }, kvm: { tls_sha256: 'AA' } }, kvm: KVM, sit: { via: 'ssh kvm', status: status() }, now: NOW });
  const out = plain(m);
  assert.equal(m.todo.length, 0);
  assert.doesNotMatch(out, /\x1b\[/);
  assert.match(out, /next look\s+in 51 s/);
  for (const s of ['THE SCREEN', 'a desktop (from a decoded frame)', 'up, at its desktop for at least 2 min', 'GL.iNet Comet (GLKVM) · kvmd 4.82 · via home LAN', 'verified: our one supervised try reached the desktop', '2 of 3 left this hour', '2 of 2 tries left before it stops', '3 of 3 cycles left today', 'none seen by this sitter yet']) assert.ok(out.includes(s), `${s}\n${out}`);
  assert.doesNotMatch(out, /fallback/);
});

test('doctor says how the second login is, with the next command as a thing to do', () => {
  const doc = (second_login) => buildDoctor({ name: 'mini', kvm: KVM, sit: { status: status({ second_login }) }, now: NOW });
  const missing = doc({ state: 'not-ready', text: 'no password for the second login on the KVM', fix: 'housesitter secret mini second-login --kvm' });
  assert.match(plain(missing), /second login: no password/);
  assert.ok(missing.todo.some((t) => t.cmd === 'housesitter secret mini second-login --kvm'));
  assert.doesNotMatch(plain(doc(undefined)), /second login/);
});

test('doctor: says what is missing, and the command that fixes it', () => {
  const m = buildDoctor({ name: 'mini', mac: { kvm: {} }, kvm: KVM, sit: { status: status({ password: 'unverified', secrets: { mac: true }, can: {}, prompt: { taught: 0, match: 0, visible: false } }) }, now: NOW });
  const cmds = m.todo.map((t) => t.cmd);
  assert.deepEqual(cmds, ['housesitter unlock mini --trial --why "<who asked>"', 'housesitter learn-prompt mini --i-see-the-field --filevault', 'housesitter adopt mini --notify ntfy']);
  const out = plain(m);
  assert.match(out, /unverified, so never typed/);
  assert.match(out, /no plug: a frozen Mac is reported, never cycled/);
  assert.match(out, /its certificate is not pinned/);
  assert.match(out, /3 THINGS TO DO/);
  assert.doesNotMatch(out, /nobody hears|nothing outside watches/);
});

test('doctor keeps only KVM discovery next when the KVM cannot be reached', () => {
  const m = buildDoctor({
    name: 'mini',
    mac: { kvm: { endpoints: [] } },
    kvm: { error: 'no route' },
    sit: { status: status({ password: 'unverified', secrets: { mac: true }, can: {}, prompt: { taught: 0 }, boot: { init: 'busybox', cron_heal: false }, streamer_forever: false }) },
    access: [{ where: 'this Mac', rootKey: 'no', password: 'no' }],
    alerts: { install: true },
    now: NOW,
  });
  assert.deepEqual(m.todo, [{
    cmd: 'housesitter adopt mini --address <kvm ip>',
    why: 'find its IP in your router’s client list, then check its Ethernet and power lights',
  }]);
  const out = plain(m);
  assert.match(out, /ONE THING TO DO/);
  assert.match(out, /router’s client list/);
  assert.doesNotMatch(out, /controller add|--notify ntfy|unlock mini|learn-prompt mini|watch-kvm mini/);

  const unread = { reading: { state: 'unconfigured', next: 'housesitter doctor mini' }, errors: ['no sitter address'] };
  const unreachable = plain(buildDoctor({ name: 'mini', kvm: { error: 'no route' }, sit: unread, now: NOW }));
  assert.match(unreachable, /sitter not configured.*no sitter address/);
  assert.doesNotMatch(unreachable, /Next: housesitter doctor mini/);
  assert.match(plain(buildDoctor({ name: 'mini', kvm: KVM, sit: unread, now: NOW })), /Next: housesitter doctor mini/);
});

test('status on a controller: the other KVM watches this one, but only its enrolled phones can hear', () => {
  const file = path.join(os.homedir(), '.config', 'housesitter', 'config.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const cfg = { macs: { studio: { kvm: { admin_password: 'env:UNSET' }, outbox: { gist: 'fixture', token: 'env:FIXTURE' } } } };
  fs.writeFileSync(file, JSON.stringify(cfg));
  // Use the actual page's check-in, registration store and response, without opening a socket.
  const page = spawnSync('python3', ['-B', '-c', `
import json, page, time
from unittest.mock import patch
now = int(time.time() * 1000)
page.save("config.json", {"name": "desk", "owner": "owner@example.com"})
kvm = {"kvm": "studio.example.ts.net", "online": True, "mac": {"name": "Studio", "word": "Awake", "tone": "good", "at": now}}
page.check_in({"name": "Air", "kvms": [kvm]}, "air", now, here="desk.example.ts.net")
handler = object.__new__(page.Handler)
handler.headers = {"Tailscale-User-Login": "owner@example.com", "X-Forwarded-For": "air"}
seen = lambda: handler.seen(handler.owner())
empty = seen()
page.save("push.json", ["invalid"])
unknown = seen()
page.save("push.json", [])
page.say({"phone": "https://web.push.apple.com/browser"})
web = seen()
page.say({"phone": "https://%s/private-address" % page.APP})
app = seen()
with patch.object(page.threading, "Thread"):
    page.hear([kvm], "desk.example.ts.net", now - 8 * 60000)
    for minute in range(7, -1, -1):
        page.hear([{"kvm": kvm["kvm"], "online": False}], "desk.example.ts.net", now - minute * 60000)
silent = seen()
handler.headers["X-Forwarded-For"] = "some-other-mac"
print(json.dumps([empty, unknown, web, app, silent, seen()]))`], {
    cwd: fileURLToPath(new URL('../device', import.meta.url)), env: { ...process.env, HOUSESITTER_HOME: os.tmpdir() }, encoding: 'utf8',
  });
  assert.equal(page.status, 0, page.stderr);
  const [empty, unknown, web, app, silent, other] = JSON.parse(page.stdout);
  const loader = `
    import os from 'node:os';
    import fs from 'node:fs';
    import child from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    const local = process.argv.includes('--local');
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    os.hostname = () => local ? 'studio.local' : 'controller.local';
    os.userInfo = () => ({ username: 'sampleuser' });
    fs.statfsSync = () => ({ bavail: 100000000, bsize: 4096 });
    const exists = fs.existsSync;
    fs.existsSync = f => String(f).endsWith('/tailscale') ? f === '/usr/local/bin/tailscale' : exists(f);
    const peer = name => ({ DNSName: name + '.example.ts.net.', Tags: ['tag:kvm'], Online: true });
    child.spawnSync = (file, args) => {
      if (file === '/usr/bin/pmset') return { status: 0, stdout: '' };
      if (file === '/usr/bin/profiles') return { status: 0, stdout: 'MDM enrollment: No' };
      if (file === '/bin/launchctl') {
        if (args[0] === 'print-disabled') return { status: 0, stdout: 'disabled services = {}' };
        if (args[1]?.endsWith('/bot.ouro.housesitter.check-in')) return { status: 0, stdout:
          '\\tstate = not running\\n\\truns = 4\\n\\tlast exit code = 0\\n\\targuments = {\\n\\t\\t/usr/bin/node\\n\\t\\thousesitter.mjs\\n\\t\\tfleet\\n\\t\\tcheck-in\\n\\t\\t--quiet\\n\\t}' };
        return { status: 113 };
      }
      if (local && file === '/usr/bin/fdesetup') return { status: 0, stdout: 'FileVault is Off.' };
      if (local && ['/usr/bin/defaults', '/usr/bin/stat'].includes(file)) return { status: 0, stdout: 'sampleuser' };
      if (file !== '/usr/local/bin/tailscale' || args.join(' ') !== 'status --json') throw new Error('unexpected process');
      return { status: 0, stdout: JSON.stringify({ Peer: { a: peer('studio'), b: peer('desk') } }) };
    };
    child.execFile = (file, args, opts, done) => {
      if (file !== '/fake/ouro' || args[0] !== 'msg' || !args.at(-1).includes('has gone silent')) throw new Error('unexpected process');
      process.stderr.write('attempted');
      done(process.env.SEND === 'yes' ? null : { code: 1 }, '', '');
    };
    child.spawn = (file, args, options) => {
      process.stderr.write('\\nstarts ' + JSON.stringify({ file, args, detached: options?.detached }) + '\\n');
      return { on() { return this; }, unref() {} };
    };
    syncBuiltinESMExports();
    globalThis.fetch = async (url, opts) => {
      if (url === 'https://desk.example.ts.net:8443/api/macs') return Response.json(JSON.parse(process.env.PAGE));
      if (url === 'https://studio.example.ts.net:8443/api/macs') throw new Error('offline');
      if (url.endsWith(':8443/api/check-in') && opts.method === 'POST') return Response.json({ ok: true });
      if (url !== 'https://api.github.com/gists/fixture' || opts.method !== 'GET') throw new Error('unexpected request');
      const content = JSON.stringify({ name: 'studio', at: Date.now(), state: 'healthy', watcher: null, secrets: { mac: true }, password: 'unverified',
        oom: { kills: [{ process: 'node', pid: 83, at: Date.now() - 90000, uptime_ms: 70000 }] },
        agent: { checked_at: Date.now() - 5000, pending: 0, last_reply_created_at: Date.now() - 12000, last_reply_at: Date.now() - 10000 },
        lessons: { boot: 0, lock: 1 }, lock_policy: 'on_request', obs: { screen: 'desktop' }, tailnet: { name: 'studio.example.ts.net', state: 'Running' } });
      return Response.json({ files: { 'studio.sitter.json': { content } } });
    };`;
  const cli = (response, args, env, starts = []) => {
    const r = spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(loader)}`, fileURLToPath(new URL('../bin/housesitter.mjs', import.meta.url)), ...args], {
      encoding: 'utf8', env: { ...process.env, HOUSESITTER_CONFIG: file, FIXTURE: 'fake', NO_COLOR: '1', PAGE: JSON.stringify(response), ...env },
    });
    assert.equal(r.status, 0, r.stderr);
    const started = (r.stderr.match(/^starts .*/gm) || []).map((l) => JSON.parse(l.slice(7)));
    assert.deepEqual(started.map(({ file, args: [program, state, options, ...more], detached }) => [file, program, state, JSON.parse(options).kind, ...more, detached]), starts, 'only a check-in asks for the prompt worker, once, and it never really runs in a test');
    return r;
  };
  const run = (response, ...flags) => {
    const r = cli(response, ['status', 'studio', ...flags]);
    assert.doesNotMatch(r.stdout, /watch-kvm studio --install|nobody hears|nothing outside watches|desk\.example|private-address|private-agent|owner@example|sampleuser|https:|undefined|NaN/);
    return r.stdout;
  };
  assert.match(run(app), /KVM desk watches this KVM.*iPhone app: phone registered with desk/);
  assert.match(run(empty), /no phone registered with desk/);
  assert.match(run(web, '--plain'), /KVM desk watches this KVM.*no phone registered with desk/);
  assert.match(run(unknown), /KVM desk watches this KVM.*registration unknown on desk/);
  const result = JSON.parse(run(app, '--json'));
  assert.equal(result.sitter.name, 'studio');
  assert.equal(result.sitter.oom.agent_response, 'replied');
  assert.equal(result.sitter.oom.kills[0].pid, 83);
  assert.equal(result.sitter_via, 'outbox (GitHub)');
  assert.equal(result.kvm_alerts.peers[0].app, true);
  assert.equal(result.startup.skip_boot_advice, false);
  assert.match(run(silent), /KVM desk watches this KVM.*last answer 8 min ago.*registered with desk/);
  const here = run(app, '--local', '--private');
  assert.match(here, /kernel killed node \(PID 83\)[\s\S]*Housesitter replied/);
  assert.match(here, /other KVMs.*unknown/i);
  assert.match(here, /FileVault off.*automatic login/);
  assert.doesNotMatch(here, /--trial|--filevault/);
  assert.equal(JSON.parse(run(app, '--local', '--json')).startup.skip_boot_advice, true);

  fs.writeFileSync(file, JSON.stringify({ ...cfg, fleet: { tell: 'private-agent' } }));
  const active = run(empty, '--plain');
  assert.match(active, /no phone registered with desk[\s\S]*agent alerts.*this Mac checked in/i);
  assert.doesNotMatch(active, /send unconfirmed/);
  assert.match(run(other, '--plain'), /agent alerts.*configured.*check-in unconfirmed/i);
  const read = (response) => JSON.parse(run(response, '--json')).kvm_alerts.fleet;
  assert.equal(read(empty).active, true);
  assert.equal(read(other).active, null, "another Mac's check-in is not this one's");
  assert.equal(read(silent).send_recorded, null, 'no ledger yet');
  const worker = [process.execPath, fileURLToPath(new URL('../src/prompt-job.mjs', import.meta.url)), path.join(os.homedir(), 'Library/Caches/housesitter/restart-copilot'), 'check-in', true];
  const send = (SEND) => cli(silent, ['fleet', 'check-in', '--quiet'], { HOUSESITTER_OURO: '/fake/ouro', SEND }, [worker]);
  assert.match(send('no').stderr, /attempted/);
  assert.equal(fs.existsSync(path.join(path.dirname(file), 'silent-kvms.json')), false);
  assert.equal(read(silent).send_recorded, null);
  const missing = run(silent, '--private');
  assert.match(missing, /! agent alerts.*send unconfirmed/);
  assert.doesNotMatch(missing, /send recorded|send failed|delivered/);
  assert.match(send('yes').stderr, /attempted/);
  assert.equal(read(silent).send_recorded, true);
  assert.match(run(silent, '--plain'), /send recorded.*receipt unknown/i);
  assert.equal(read(app).send_recorded, null, 'a previous send does not describe a KVM that answered');
  fs.writeFileSync(file, JSON.stringify({ ...cfg, fleet: { tell: 'private-agent' }, launchd_disabled: ['bot.ouro.housesitter.check-in'] }));
  assert.match(run(empty, '--plain'), /agent alerts.*configured.*scheduled check-in unconfirmed/i);
  fs.writeFileSync(file, JSON.stringify({ ...cfg, agent: 'private-agent', fleet: { agent: 'private-agent' } }));
  assert.equal(read(empty), null, 'a display name or default agent is not a silence alert route');
});

test('doctor: honest timers and unreachable parts', () => {
  const late = plain(buildDoctor({ name: 'mini', kvm: { error: 'no KVM endpoint answered' }, sit: { status: status({ at: NOW - 400000 }) }, now: NOW }));
  assert.match(late, /LATE: is the sitter running\?/);
  assert.doesNotMatch(late, /next look/);
  assert.match(late, /not reached: no KVM endpoint answered/);
  const viaOutbox = (ago, mac = {}) => plain(buildDoctor({ name: 'mini', mac, kvm: { error: 'no KVM endpoint answered' }, sit: { via: 'outbox (GitHub)', status: status({ at: NOW - ago }) }, now: NOW }));
  assert.match(viaOutbox(540000), /came on schedule; not a current look/);
  assert.doesNotMatch(viaOutbox(540000), /LATE: is the sitter running/);
  assert.match(viaOutbox(13 * 60000), /LATE: is the sitter running\?/);
  assert.match(viaOutbox(13 * 60000, { outbox: { beat_min: 15 } }), /came on schedule/);
  const none = plain(buildDoctor({ name: 'mini', kvm: KVM, sit: { errors: ['ssh: no route'] }, now: NOW }));
  assert.match(none, /no word from its sitter \(ssh: no route\)/);
  assert.match(none, /no picture yet/);
});

test('doctor: an open incident, the last one, and a stopped budget', () => {
  const out = plain(buildDoctor({ name: 'mini', kvm: KVM, sit: { status: status({ state: 'filevault', incident: { started: NOW - 300000, notified_at: NOW - 200000 }, last_incident: { started: NOW - 86400000, ended: NOW - 86000000, actions: ['unlock'], told_you: false }, budgets: { unlock_since_desktop: [2, 2], unlock_hour: [2, 3], cycles_day: [0, 3], blocked: '2 tries since the Mac was last at its desktop, so it stops' } }) }, now: NOW }));
  assert.match(out, /waiting to be unlocked, or still starting up/);
  assert.match(out, /open since .* \(5 min\), and it told you/);
  assert.match(out, /unlock; nobody was woken/);
  assert.match(out, /stopped: 2 tries since the Mac was last at its desktop/);
});

test('glimpse: two pixels to a character in colour, shades without', () => {
  const g = { w: 2, h: 2, rgb: Buffer.from([255, 0, 0, 0, 0, 255, 255, 255, 255, 0, 0, 0]).toString('base64') };
  const c = glimpse(painter(true), g);
  assert.match(c[1], /38;2;255;0;0m\x1b\[48;2;255;255;255m▀/);
  const p = glimpse(painter(false), g);
  assert.equal(p.length, 3);
  assert.equal(width(p[1]), 4);
});

test('demo: the real evening, read by the same rules as the sitter', () => {
  const steps = replay();
  assert.deepEqual(steps.slice(0, 5).map((s) => [s.at, s.kind, s.seen.visible]), [['10:32', 'prompt_like', false], ['17:59', 'desktop', false], ['18:07', 'prompt_like', true], ['18:07', 'prompt_like', true], ['18:15', 'desktop', false]]);
  assert.equal(steps[5].key, 'restart');
  assert.equal(steps[2].seen.match, 1);
  assert.ok(steps[3].seen.match >= 0.9 && steps[3].seen.match < 1);
  const text = renderEvening(steps).flat().join('\n');
  assert.match(text, /won't type: no password field on its[\s\S]{0,80}picture/);
  assert.match(text, /the prompt it was taught: 100%,[\s\S]{0,80}then 9[0-9]% as the wallpaper moved/);
  assert.match(text, /18:32:37  typed the password, once/);
  assert.match(text, /a desktop, not shown/);
  assert.doesNotMatch(text, /\x1b\[/);
});

test('demo: Node and the sitter read the evening\'s frames alike', () => {
  const e = loadEvening();
  const py = `
import base64, json, sys
sys.path.insert(0, ${JSON.stringify(fileURLToPath(new URL('../device', import.meta.url)))})
import sitter as S
e = json.load(open(${JSON.stringify(fileURLToPath(new URL('../assets/evening.json', import.meta.url)))}))
out = []
for f in e["frames"]:
    ff = {"mean": f["mean"], "top_edges": f["top_edges"], "_lum": base64.b64decode(f["lum"]) if f.get("lum") else None}
    out.append([S.classify_frame(ff), round(S.prompt_match(e["prompt_points"], ff), 3)])
print(json.dumps(out))`;
  const r = spawnSync('python3', ['-c', py], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const node = replay(e).map((s) => [s.kind, s.kind === 'prompt_like' ? s.seen.match : 0]);
  const pyOut = JSON.parse(r.stdout).map(([k, m]) => [k, k === 'prompt_like' ? m : 0]);
  assert.deepEqual(node, pyOut);
});

test('the prompt matcher is two-sided: a frame bright everywhere never matches', () => {
  const e = loadEvening();
  const n = e.frames.find((f) => f.lum).lum.length;
  for (const v of [255, 200, 128]) assert.equal(promptMatch(e.prompt_points, Buffer.alloc(n, v)), 0);
});

test('--private keeps email addresses out of a screenshot', async () => {
  const { maskEmails } = await import('../src/doctor.mjs');
  assert.equal(maskEmails('ntfy and email to ada.lovelace@example.com; 23:30 notify: posted 200, emailed ada@example.com'), 'ntfy and email to a…@example.com; 23:30 notify: posted 200, emailed a…@example.com');
});

test('doctor: a heartbeat probe says how old the beat is, and never where it lives', () => {
  const url = 'https://gist.githubusercontent.com/someone/secret0123/raw/mini.json';
  const mac = { notify: { kind: 'ntfy' }, heartbeat: { url: 'x' }, kvm: { tls_sha256: 'AA' }, health: { kind: 'json_age', url, field: 'at' } };
  const fresh = plain(buildDoctor({ name: 'mini', mac, kvm: KVM, sit: { via: 'ssh kvm', status: status({ obs: { screen: 'desktop', eyes: 'frame', answers: true, clock_ticking: true, heartbeat_age_min: 0.4 }, probes: { health: true } }) }, now: NOW }));
  assert.match(fresh, /answers\s+yes: its heartbeat is 0.4 min old/);
  assert.doesNotMatch(fresh, /secret0123|gist/);
  const stale = plain(buildDoctor({ name: 'mini', mac, kvm: KVM, sit: { status: status({ obs: { screen: 'desktop', answers: false, clock_ticking: true, heartbeat_age_min: 9.1 }, probes: { health: true } }) }, now: NOW }));
  assert.match(stale, /answers\s+NO: its heartbeat is 9.1 min old/);
});

test('doctor: "at least" rounds down, and a restart unlocked by itself is the last incident when it is newer', async () => {
  const { age } = await import('../src/paint.mjs');
  assert.equal(age(92 * 60000), '1 h 32 min');
  assert.equal(age(89 * 60000 + 59000), '89 min');
  assert.equal(age(2 * 3600000), '2 h');
  const recent = [{ at: NOW - 3600000, kind: 'unlock', result: 'typed the password at the FileVault prompt it was taught (frame, password verified)' }, { at: NOW - 60000, kind: 'notify', result: 'posted 200', test: true }];
  const li = { started: NOW - 7200000, ended: NOW - 7140000, actions: ['unlock'], told_you: false };
  const out = plain(buildDoctor({ name: 'mini', mac: { notify: { kind: 'ntfy' }, heartbeat: { url: 'x' }, kvm: { tls_sha256: 'AA' } }, kvm: KVM, sit: { status: status({ recent, last_incident: li }) }, now: NOW }));
  assert.match(out, /LAST INCIDENT\s+● \d\d:\d\d: a restart's FileVault, unlocked by the sitter; nobody was woken/);
  assert.match(out, /RECENT\s+\d\d:\d\d\s+TEST alert: posted 200/);
  const older = plain(buildDoctor({ name: 'mini', mac: { notify: { kind: 'ntfy' }, heartbeat: { url: 'x' }, kvm: { tls_sha256: 'AA' } }, kvm: KVM, sit: { status: status({ recent: [], last_incident: li }) }, now: NOW }));
  assert.match(older, /LAST INCIDENT\s+● \d\d:\d\d to \d\d:\d\d: unlock; nobody was woken/);
});

test('the mutual watch: doctor shows the reported label and warns when that watch goes quiet', () => {
  const mac = { notify: { kind: 'ntfy' }, kvm: { tls_sha256: 'AA' } };
  const on = plain(buildDoctor({ name: 'mini', mac, kvm: KVM, sit: { status: status({ watcher: { by: 'studio', at: NOW - 40000 } }) }, now: NOW }));
  assert.match(on, /Mac watch \(reported as studio\): last check 40 s ago; alert destination unknown/);
  assert.doesNotMatch(on, /watch-kvm mini --install/);
  const quiet = plain(buildDoctor({ name: 'mini', mac, kvm: KVM, sit: { status: status({ watcher: { by: 'studio', at: NOW - 900000 } }) }, now: NOW }));
  assert.match(quiet, /Mac watch \(reported as studio\): last checked 15 min ago\. Is housesitter watch-kvm running there\?/);
});

test('an external watch reported by the sitter still counts on a controller without its URL', () => {
  for (const key of ['watched_by', 'heartbeat']) {
    const st = status({ probes: { [key]: true } });
    const text = plain(buildDoctor({ name: 'studio', sit: { status: st }, now: NOW }));
    assert.match(text, /dead man's switch/);
    assert.doesNotMatch(text, /nobody hears|watch-kvm studio --install/);
  }
});

test('a missing or future Mac check-in time is not a current watch', () => {
  for (const at of [undefined, null, NOW + 1, 'yesterday']) {
    const st = status({ watcher: { by: 'studio', at } });
    const text = plain(buildDoctor({ name: 'studio', sit: { status: st }, now: NOW }));
    assert.match(text, /check time unknown/);
    assert.doesNotMatch(text, /last check |NaN|undefined/);
  }
});

test('a different Mac or KVM cannot vouch for the target; an on-schedule outbox copy still identifies it', () => {
  const mac = { name: 'studio', outbox: { gist: 'fixture' } };
  const sit = { via: 'outbox (GitHub)', status: status({ name: 'studio', at: NOW - 9 * 60000, tailnet: { name: 'studio.example.ts.net' } }) };
  assert.equal(targetKvm(mac, sit, NOW), 'studio.example.ts.net');
  assert.equal(targetKvm(mac, sit, NOW + 3 * 60000), null);
  assert.equal(targetKvm({ ...mac, kvm: { endpoints: [{ url: 'https://other.example.ts.net' }] } }, sit, NOW), null);
  assert.equal(targetKvm({ ...mac, name: 'other' }, sit, NOW), null);
});

test('only confirmed automatic login skips boot advice, without hiding lock policy or an armed trial', () => {
  const show = (automatic, extra) => {
    const st = status({ password: 'unverified', lock_policy: 'on_request', lessons: { boot: 0, lock: 1 }, ...extra });
    return plain(buildDoctor({ name: 'studio', now: NOW, startup: startupFacts(st, automatic), sit: { status: st } }));
  };
  for (const extra of [{}, { lessons: null, prompt: { taught: 0 } }, { secrets: { mac: false } }]) {
    const text = show(true, extra);
    assert.match(text, /FileVault off.*automatic login/);
    assert.match(text, /lock screen: unlocks it when an agent asks/);
    assert.doesNotMatch(text, /--trial|--filevault|secret studio mac-password/);
  }
  assert.match(show(true, { password: 'trial' }), /supervised try is armed/);
  assert.match(show(true, { lock_policy: false, restart_login: true }), /stays locked unless you ask[\s\S]*after a restart: logs in once/);
  assert.match(show(true, { lock_policy: false, restart_login: false }), /after a restart: waits for you/);
  assert.doesNotMatch(show(true, { lock_policy: false }), /after a restart: /, 'an older sitter does not say');
  for (const automatic of [undefined, false]) assert.match(show(automatic), /--trial[\s\S]*--filevault/);
  assert.match(show(true, { state: 'filevault', obs: { screen: 'filevault' } }), /--trial[\s\S]*--filevault/);
});

function local({ host = 'studio', fv = 'FileVault is Off.', login = 'ada', account = 'ada', job, watch, lastResult, installed = false, ...over } = {}) {
  const mac = { name: 'studio', kvm: { endpoints: [{ url: 'https://studio.example.ts.net' }], plug: { url: 'http://plug' } },
    notify: { kind: 'ntfy', url: 'https://ntfy.example.com/topic' } };
  const sit = { status: status({ name: 'studio', watcher: null }), via: 'ssh studio.example.ts.net' };
  const run = (file, args) => {
    const ok = (stdout) => ({ status: 0, stdout });
    if (file === '/usr/bin/fdesetup') return ok(fv);
    if (file === '/usr/bin/defaults') return ok(login);
    if (file === '/usr/bin/stat') return ok(account);
    assert.equal(file, '/bin/launchctl');
    if (args[0] === 'print-disabled') return ok('disabled services = {}');
    const program = args[1].includes('kvm-plug') ? job && 'plug studio watch --kvm --agent keeper' : watch && 'watch-kvm studio --once';
    if (program) return ok(`\tstate = not running\n\truns = 3\n\tlast exit code = 0\n\targuments = {\n\t\t/usr/bin/node\n\t\thousesitter.mjs\n\t\t${program.split(' ').join('\n\t\t')}\n\t}`);
    return { status: 113, stderr: 'Could not find service' };
  };
  return localChecks({ mac, cfg: { macs: { studio: mac } }, here: host, sit, now: NOW, ...over },
    { run, platform: 'darwin', user: 'ada', installed: () => installed, plugState: () => ({ last_look_at: job }), watchState: () => ({ last_check_at: watch, last_result: lastResult }) });
}

test('a matching Mac name cannot override conflicting KVM identities for any status advice', () => {
  const mac = { name: 'studio', kvm: { endpoints: [{ url: 'https://studio.example.ts.net' }] }, notify: { kind: 'ntfy', url: 'https://ntfy.example.com/topic' } };
  const sit = { via: 'ssh studio.example.ts.net', status: status({ name: 'studio', tailnet: { name: 'other.example.ts.net' }, watcher: { at: NOW, by: 'other' }, probes: { watched_by: true } }) };
  const checks = local({ mac, sit });
  assert.notEqual(checks.automatic, true);
  assert.notEqual(checks.canInstall, true);
  const result = alertFacts({ mac, sit, local: checks, now: NOW });
  assert.equal(result.mac, null);
  assert.equal(result.external, false);
});

test('a local monitor URL never turns a stale or missing sitter probe green', () => {
  for (const key of ['watched_by', 'heartbeat']) {
    const mac = { name: 'studio', [key]: { url: 'https://example.com/old' } };
    const check = (probe, ago = 0) => {
      const sit = { status: status({ name: 'studio', at: NOW - ago, probes: { [key]: probe } }) };
      const alerts = alertFacts({ mac, sit, now: NOW });
      const text = plain(buildDoctor({ name: 'studio', mac, sit, now: NOW, alerts }));
      assert.doesNotMatch(text + JSON.stringify(alerts), /example\.com/);
      return { alerts, text };
    };
    assert.equal(check(false).alerts.external, false);
    assert.match(check(false).text, /! dead man's switch configured on this Mac; the sitter reports none/);
    assert.equal(check(true).alerts.external, true);
    assert.match(check(true).text, /● .*dead man's switch/);
    for (const { alerts, text } of [check(false, 180001), check(true, 180001), check(undefined)]) {
      assert.equal(alerts.external, null);
      assert.equal(alerts.external_configured, true);
      assert.match(text, /○ dead man's switch configured on this Mac.*unknown/);
      assert.doesNotMatch(text, /● .*dead man's switch/);
    }
  }
});

test('a failed Mac notice is visible without its private error even when the job exits successfully', () => {
  for (const lastResult of ['failed: https://example.com/private', 'no notify target']) {
    const alerts = alertFacts({ local: local({ watch: NOW, lastResult, job: NOW }), now: NOW });
    const text = plain(buildDoctor({ name: 'studio', alerts, now: NOW }));
    assert.equal(alerts.mac.last_alert_failed, true);
    assert.match(text, /! Mac watch.*last alert failed/);
    assert.match(text, /plug watch.*configured.*agent keeper/);
    assert.doesNotMatch(text + JSON.stringify(alerts), /example.com|private/);
  }
});

test('startup requires this Mac, FileVault definitively off and automatic login for the same console account', () => {
  assert.equal(local().automatic, true);
  for (const extra of [{ fv: 'FileVault is On.' }, { fv: 'FileVault is Off. Encryption in progress.' }, { login: '' }, { login: 'another' }, { account: 'root' }, { host: 'controller' },
    { cfg: { macs: { studio: {}, other: { watch: { by: 'studio' } } } } }, { sit: { status: status({ name: 'studio', at: NOW - 600000 }) } }]) {
    assert.notEqual(local(extra).automatic, true);
  }
});

test('a local install needs a usable route, a destination and a gap in coverage; only a running plug watch reports to an agent', () => {
  const here = local();
  const facts = (options) => alertFacts({ now: NOW, local: here, ...options });
  assert.equal(facts({}).install, true);
  for (const opts of [{ installed: true }, { host: 'other' }, { cfg: { macs: {} } }, { cfg: { macs: { studio: {} }, launchd_disabled: ['bot.ouro.housesitter.watch-kvm.studio'] } },
    { sit: { via: 'ssh 192.168.0.2 (fallback)', status: status({ name: 'studio' }) } },
    { mac: { name: 'studio', kvm: { endpoints: [{ url: 'https://studio.example.ts.net' }], ssh_key: '~/other-key' }, notify: { kind: 'ntfy', url: 'https://ntfy.example.com/topic' } } },
    { mac: { name: 'studio', kvm: { endpoints: [{ url: 'https://studio.example.ts.net' }] }, notify: { kind: 'ntfy' } } },
    { mac: { name: 'studio', kvm: { endpoints: [{ url: 'https://studio.example.ts.net' }] }, notify: { kind: 'webhook', url: 'https://example.com/notify' } } },
    { mac: { name: 'studio', kvm: { endpoints: [] } } }, { sit: { status: status({ name: 'other' }) } }]) {
    assert.equal(facts({ local: local(opts) }).install, false);
  }
  for (const opts of [{ peers: [{ kvm: 'desk', at: NOW, app: true }] }, { mac: { watched_by: { url: 'https://external.example' } } },
    { sit: { status: status({ watcher: { by: 'other', at: NOW - 20000 } }) } }]) assert.equal(facts(opts).install, false);
  const active = facts({ local: local({ job: NOW - 1000 }) });
  assert.equal(active.plug?.agent, 'keeper');
  assert.equal(active.install, false);
  assert.match(plain(buildDoctor({ name: 'studio', alerts: active, now: NOW })), /plug watch.*agent keeper/);
  assert.equal(facts({ local: local({ job: NOW - 600000 }) }).plug, null);
  assert.equal(facts({ sit: { status: status({ agent: { watcher: true, daemon: true } }) } }).plug, null);
});

test('no registered phone on one KVM leaves the local Mac, plug and external routes intact', () => {
  const peers = [{ kvm: 'desk', at: NOW, app: false }];
  const alerts = alertFacts({ mac: { heartbeat: { url: 'https://example.com/private' } }, local: local({ watch: NOW, job: NOW }), peers, now: NOW });
  const text = plain(buildDoctor({ name: 'studio', alerts, now: NOW }));
  assert.match(text, /KVM desk watches.*no phone registered with desk/);
  assert.match(text, /on this Mac.*ntfy configured/);
  assert.match(text, /plug watch.*agent keeper/);
  assert.match(text, /dead man's switch/);
  assert.doesNotMatch(text + JSON.stringify(alerts), /https:|nobody|watch-kvm studio --install/);
});

test('doctor shows what the Mac\'s watch sent, by its title', () => {
  const recent = [{ at: NOW - 300000, kind: 'notify', test: true, result: "posted by the Mac's watch (TEST): TEST: mini's KVM is silent, emailed" }, { at: NOW - 200000, kind: 'notify', result: "posted by the Mac's watch: mini's KVM is back" }];
  const out = plain(buildDoctor({ name: 'mini', mac: { notify: { kind: 'ntfy' }, kvm: { tls_sha256: 'AA' } }, kvm: KVM, sit: { status: status({ recent }) }, now: NOW }));
  assert.match(out, /TEST from the Mac's watch: mini's KVM is silent, emailed/);
  assert.match(out, /from the Mac's watch: mini's KVM is back\n/);
});

test('doctor says when the NPU read the clock, and how fast', () => {
  const out = plain(buildDoctor({ name: 'mini', mac: { notify: { kind: 'ntfy' }, kvm: { tls_sha256: 'AA' } }, kvm: KVM, sit: { status: status({ obs: { screen: 'desktop', eyes: 'frame', clock_ticking: true, clock: { text: 'Mon Nov 9 8:05 AM', on: 'npu', ms: 1.07 } } }) }, now: NOW }));
  assert.match(out, /clock\s+moving: reads 8:05 AM, on the KVM's NPU in 1\.07 ms/);
  const old = plain(buildDoctor({ name: 'mini', mac: {}, kvm: KVM, sit: { status: status({ obs: { screen: 'desktop', eyes: 'frame', clock_ticking: true } }) }, now: NOW }));
  assert.match(old, /clock\s+moving\n/);
  const lock = plain(buildDoctor({ name: 'mini', mac: {}, kvm: KVM, sit: { status: status({ obs: { screen: 'login', eyes: 'frame', lock_clock_ticking: false, clock: { text: '10:56', on: 'npu', ms: 1.4, where: 'lock' } } }) }, now: NOW }));
  assert.match(lock, /clock\s+NOT moving: reads 10:56 on the lock screen, on the KVM's NPU in 1\.4 ms/);
});

test('doctor: who can reach the KVM, read back, or loudly not (#27)', () => {
  const at = (ingress) => plain(buildDoctor({ name: 'mini', mac: { notify: { kind: 'ntfy' }, heartbeat: { url: 'x' }, kvm: { tls_sha256: 'AA' } }, kvm: KVM, sit: { via: 'ssh kvm', status: status({ ingress }) }, now: NOW }));
  assert.match(at({ ok: true, mode: 'lan', at: NOW - 600000, checked_at: NOW - 120000 }), /reached by the LAN's private addresses and the tailnet \(SSH, HTTP, HTTPS\) · read back 2 min ago/);
  assert.match(at({ ok: true, mode: 'tailnet', at: NOW - 60000 }), /reached by the tailnet only/);
  const m = buildDoctor({ name: 'mini', mac: { kvm: { tls_sha256: 'AA' } }, kvm: KVM, sit: { status: status({ ingress: { ok: false, mode: 'lan', since: NOW - 420000, detail: 'iptables-restore refused it (x); the rules from before are still in force' } }) }, now: NOW });
  assert.match(plain(m), /NOT filtering who reaches it since/);
  assert.ok(m.todo.some((t) => t.cmd === 'housesitter adopt mini'));
  assert.doesNotMatch(at(undefined), /reached by|NOT filtering/, 'an older sitter says nothing, rather than guess');
});

test('doctor: who can get into the KVM, each way as it was tried, and a hard fail with fewer than two that work', () => {
  const facts = (over = {}) => adminFacts({ name: 'mini', mac: {}, shell: true, has: () => true, exists: () => true, here: 'aris-mac-mini', keyPath: '/k', ...over });
  assert.deepEqual(facts(), { here: 'aris-mac-mini', password: true, passwordRef: 'keychain:housesitter/mini-kvm-admin', rootKey: true, keyPath: '/k' });
  assert.equal(facts({ shell: false }).rootKey, false, 'a key that did not get in, or a watch-only key that answers status but runs no shell');
  assert.equal(facts({ exists: () => false }).rootKey, null, 'no key at all');
  const home = (where, rootKey = 'yes', password = 'yes', why) => ({ where, rootKey, password, ...(why ? { why } : {}) });
  const run = (...access) => { const m = buildDoctor({ name: 'mini', kvm: KVM, sit: { via: 'ssh kvm', status: status() }, now: NOW, access }); return { m, out: plain(m) }; };

  // The mini is down: what still gets in is in plain sight, and one Mac being down is not a failure.
  const outage = run(home('laptop'), home('mini', 'unknown', 'unknown', 'did not answer over SSH'), home('vault'));
  assert.match(outage.out, /KVM ACCESS +! root key: laptop ✓, mini \?, vault ✓ · admin password: laptop ✓, mini \?, vault ✓/);
  assert.match(outage.out, /mini: did not answer over SSH/);
  assert.equal(outage.m.adminBlocked, false);
  assert.ok(!outage.m.todo.some((t) => /controller|housesitter doctor/.test(t.cmd)));

  const one = run(home('laptop'), home('vault', 'none', 'none', 'no item'));
  assert.equal(one.m.adminBlocked, true, 'one that works is a hard fail, not a warning');
  assert.match(one.out, /root key: only laptop's works; refused or missing on vault\. Lose it/);
  assert.equal(one.m.todo[0].cmd, 'housesitter controller backup mini');

  // The same count, for a different reason: a Mac asleep, or a KVM that is down, has lost no keys.
  const asleep = run(home('laptop'), home('mini', 'unknown', 'unknown', 'did not answer over SSH'));
  assert.equal(asleep.m.adminBlocked, true);
  assert.match(asleep.out, /only laptop's works; not checked on mini, which says nothing/);
  assert.ok(!asleep.m.todo.some((t) => /controller|housesitter doctor/.test(t.cmd)), 'nothing to do about keys that are not lost');
  assert.match(run(home('laptop', 'unknown', 'unknown'), home('vault', 'unknown', 'unknown')).out, /root key: none was seen to work; not checked on laptop and vault/);
  assert.equal(run(home('laptop'), home('mini', 'unknown', 'unknown'), home('vault', 'none', 'none')).m.todo[0].cmd, 'housesitter controller backup mini');

  // In an outage a Mac with no keys is sent to the vault, not to the Mac that is down; a refused vault copy is no help.
  const empty = run(home('laptop', 'none', 'none'), home('mini', 'unknown', 'unknown'), home('vault'));
  assert.deepEqual([empty.m.todo[0].cmd, /puts back this Mac's root key and admin password from the vault/.test(empty.m.todo[0].why)], ['housesitter doctor mini', true]);
  const both = run(home('laptop', 'yes', 'no'), home('mini'), home('vault', 'yes', 'no'));
  assert.equal(both.m.todo[0].cmd, 'housesitter controller add mini laptop');

  const stale = run(home('laptop', 'no'), home('mini'), home('vault'));
  assert.match(stale.out, /root key: laptop ✗, mini ✓/, 'a key file that does not get in is not a key');
  assert.equal(stale.m.todo[0].cmd, 'housesitter doctor mini');
  const bare = run(home('laptop', 'none', 'none'), home('mini'), home('vault', 'none', 'none'));
  assert.match(bare.out, /root key: laptop none/);
  assert.deepEqual([bare.m.todo[0].cmd, bare.m.todo[0].why.split(':')[0]], ['housesitter controller add mini laptop', 'on a Mac that gets into the KVM (mini)']);
  assert.doesNotMatch(plain(buildDoctor({ name: 'mini', kvm: KVM, sit: { status: status() }, now: NOW })), /KVM ACCESS/);
});

test('doctor reports failure-report choices read-only in JSON, plain and rendered views', () => {
  const file = path.join(os.homedir(), 'recipient-studio.json');
  const kvm = { endpoints: [{ url: 'https://studio.example.invalid' }], admin_password: 'env:FIXTURE_ADMIN', tls_sha256: 'fixture' };
  fs.writeFileSync(file, JSON.stringify({ macs: { studio: { kvm, controllers: ['desk', 'air'] } } }));
  const before = fs.readFileSync(file, 'utf8');
  for (const [state, expected, exit] of [
    ['missing', /nobody receives them.*no escalation grant file/, 3],
    ['empty', /nobody receives them.*no active escalation holder/, 3],
    ['untrusted', /unreadable, malformed or not trusted; not a missing choice/, 3],
    ['malformed', /malformed entries.*coverage unknown/, 3],
    ['configured', /1 recipient configured; delivery not tested/, 0],
    ['unknown', /recipient unknown/, 0],
  ]) {
    const report = { state, ...(state === 'configured' ? { count: 1 } : {}) };
    for (const flags of [['--json'], ['--plain'], ['--private']]) {
      const result = spawnSync(process.execPath, ['--import', './test/fixtures/doctor-cli.mjs', 'bin/housesitter.mjs', 'doctor', 'studio', ...flags], {
        cwd: path.join(import.meta.dirname, '..'), encoding: 'utf8', timeout: 60000,
        env: {
          ...process.env, HOUSESITTER_CONFIG: file, FIXTURE_ADMIN: 'fixture', FIXTURE_REPORTS: JSON.stringify(report),
          FIXTURE_SIGNERS: JSON.stringify({ 'peer-mac-desk': true, 'peer-mac-laptop': true }), NO_COLOR: '1',
        },
      });
      assert.equal(result.stderr, '');
      assert.equal(result.status, exit, result.stdout);
      if (flags.includes('--json')) assert.deepEqual(JSON.parse(result.stdout).kvm_reports, report);
      else assert.match(result.stdout, expected);
      assert.equal(fs.readFileSync(file, 'utf8'), before);
    }
  }
});

test('doctor: working root keys and passwords cannot stand in for controller signing keys', () => {
  const file = path.join(os.homedir(), 'studio.json');
  const kvm = { endpoints: [{ url: 'https://studio.example.invalid', label: 'fixture' }], admin_password: 'env:FIXTURE_ADMIN', tls_sha256: 'fixture' };
  fs.writeFileSync(file, JSON.stringify({ macs: { studio: { kvm, controllers: ['desk', 'air'], notify: { kind: 'ntfy' } } } }));
  const run = (command, flags, signers, exit, env = {}) => {
    const r = spawnSync(process.execPath, ['--import', './test/fixtures/doctor-cli.mjs', 'bin/housesitter.mjs', command, 'studio', ...flags], {
      cwd: path.join(import.meta.dirname, '..'), encoding: 'utf8', timeout: 60000,
      env: { ...process.env, HOUSESITTER_CONFIG: file, FIXTURE_ADMIN: 'fixture', FIXTURE_SIGNERS: JSON.stringify(signers), NO_COLOR: '1', ...env },
    });
    assert.equal(r.stderr, '');
    assert.equal(r.status, exit, r.stdout);
    if (flags.includes('--json')) return JSON.parse(r.stdout);
    assert.match(r.stdout, /root key: desk ✓, air ✓.*admin password: desk ✓, air ✓/);
    assert.doesNotMatch(r.stdout, /peer-mac-|FIXTURE_ADMIN|undefined|NaN/);
    return r.stdout;
  };
  const one = { 'peer-mac-desk': true, 'peer-mac-other': true };
  const both = { ...one, 'peer-mac-laptop': true };
  const unreadable = { ...one, 'peer-mac-laptop': false };
  for (const flags of [['--private'], ['--plain']]) {
    assert.match(run('doctor', flags, one, 3), /signing keys.*desk readable, air not listed[\s\S]*housesitter controller add studio air/);
    assert.match(run('doctor', flags, unreadable, 3), /signing keys.*air unreadable/);
    assert.match(run('doctor', flags, {}, 3), /signing keys.*desk not listed, air not listed[\s\S]*housesitter controller add studio desk/);
    const ok = run('doctor', flags, both, 0);
    assert.match(ok, /signing keys.*desk readable, air readable/);
    assert.doesNotMatch(ok, /controller add|peer authorize/);
  }
  assert.match(run('status', ['--plain'], one, 0), /signing keys.*air not listed/);
  const report = run('doctor', ['--json'], one, 3);
  assert.deepEqual(report.signing, { state: 'incomplete', controllers: [{ where: 'desk', state: 'readable' }, { where: 'air', state: 'missing' }] });
  assert.equal(report.access[1].self, undefined);
  assert.equal(run('doctor', ['--json'], both, 0).signing.state, 'covered');
  assert.equal(run('doctor', ['--json'], both, 0, { FIXTURE_HERE: 'Laptop.local' }).signing.state, 'covered', 'the local controller can be listed by alias');
  assert.equal(run('doctor', ['--json'], { 'peer-mac-desk': true, 'peer-mac-oldair': true }, 0, { FIXTURE_KID: 'mac-oldair' }).signing.state, 'covered', 'a renamed Mac keeps the ID its key was made with');
  const silent = { FIXTURE_NO_ID: '1' };
  assert.deepEqual(run('doctor', ['--json'], { 'peer-mac-desk': true, 'peer-mac-air': true }, 0, silent).signing, { state: 'unchecked', controllers: [{ where: 'desk', state: 'readable' }, { where: 'air', state: 'unchecked' }] }, 'a Mac that is down has lost no key');
  assert.equal(run('doctor', ['--json'], one, 3, silent).signing.state, 'unknown', "a leftover key is not the silent Mac's");
  assert.equal(run('doctor', ['--json'], both, 0, { FIXTURE_ROOT: 'no' }).access[1].rootKey, 'no', 'unrelated JSON exit behavior is unchanged');
  assert.equal(run('status', ['--json'], {}, 0).signing.state, 'incomplete');
  assert.equal(run('doctor', ['--json', '--local'], one, 0).access.length, 1);
});

test('doctor counts distinct controller signing IDs only in current status for this KVM', () => {
  const both = { 'peer-mac-desk': true, 'peer-mac-air': true };
  const check = (over, controllers = ['Desk', 'air'], via = 'ssh') => {
    const mac = { name: 'studio', controllers, kvm: { endpoints: [{ url: 'https://studio.example.ts.net' }] } };
    const access = [...controllers, 'vault'].map((where) => ({ where, rootKey: 'yes', password: 'yes' }));
    const sit = { via, status: status({ name: mac.name, secrets: both, ...over }) };
    return buildDoctor({ name: mac.name, mac, access, sit, now: NOW });
  };
  for (const over of [{ secrets: null }, { secrets: { ...both, 'peer-mac-air': 'true' } }, { at: NOW - 300000 }, { at: NOW + 1 }, { name: 'other' }, { tailnet: { name: 'other.example.ts.net' } }]) {
    const m = check(over);
    assert.equal(m.signing.state, 'unknown');
    assert.equal(m.adminBlocked, true);
    assert.doesNotMatch(plain(m), /controller add|peer authorize/);
  }
  assert.equal(check({ at: NOW - 300000 }, undefined, 'outbox (GitHub)').adminBlocked, false);
  assert.equal(check({}, ['desk']).adminBlocked, true, 'a vault copy is not another signer');
  assert.equal(check({}, ['desk', 'air', 'third']).adminBlocked, true, 'every listed controller matters');
  const twins = check({ secrets: { 'peer-mac-abcdefghijklmnopqrst': true } }, ['abcdefghijklmnopqrst-1', 'abcdefghijklmnopqrst-2']);
  assert.equal(twins.adminBlocked, true);
  assert.match(plain(twins), /same signing ID/);
  const lan = { name: 'studio', controllers: ['desk', 'air'], kvm: { endpoints: [{ url: 'https://studio.example.ts.net' }] } };
  const got = signingFacts(lan, { via: 'ssh', status: status({ name: 'studio', secrets: both }) }, [{ where: 'desk.lan', signer: 'mac-desk' }, { where: 'desk', self: null }, { where: 'air', self: null }], NOW);
  assert.deepEqual(got, { state: 'unchecked', controllers: [{ where: 'desk', state: 'readable' }, { where: 'air', state: 'unchecked' }] }, 'this Mac counts under its listed name');
  for (const order of [['desk', 'air'], ['air', 'desk']]) {
    const m = buildDoctor({ name: 'studio', mac: lan, now: NOW, sit: { via: 'ssh', status: status({ name: 'studio', secrets: { 'peer-mac-desk': true } }) }, access: order.map((where) => ({ where, signer: 'mac-desk', rootKey: 'yes', password: 'yes' })) });
    assert.match(plain(m), /controller add studio air/, 'only the Mac with the copied key gets a new one, wherever doctor runs');
  }
});

test('doctor: says when kvmd\'s streamer stops between looks, and how to keep it up', () => {
  const off = buildDoctor({ name: 'mini', kvm: KVM, sit: { status: status({ streamer_forever: false }) }, now: NOW });
  assert.match(plain(off), /kvmd's streamer stops between looks/);
  assert.ok(off.todo.some((t) => t.cmd === 'housesitter adopt mini'));
  assert.doesNotMatch(plain(buildDoctor({ name: 'mini', kvm: KVM, sit: { status: status({ streamer_forever: true }) }, now: NOW })), /streamer stops/);
  assert.doesNotMatch(plain(buildDoctor({ name: 'mini', kvm: KVM, sit: { status: status() }, now: NOW })), /streamer stops/, 'an older sitter that does not say is not flagged');
});

test('doctor: counts kvmd\'s streamer restarts when the sitter can see them', () => {
  assert.match(plain(buildDoctor({ name: 'mini', kvm: KVM, sit: { status: status({ streamer_restarts_hour: 0 }) }, now: NOW })), /kvmd's streamer: no restarts in the last hour/);
  assert.match(plain(buildDoctor({ name: 'mini', kvm: KVM, sit: { status: status({ streamer_restarts_hour: 7 }) }, now: NOW })), /kvmd's streamer restarted 7 times in the last hour/);
  assert.doesNotMatch(plain(buildDoctor({ name: 'mini', kvm: KVM, sit: { status: status({ streamer_restarts_hour: null }) }, now: NOW })), /streamer restarted|no restarts/);
});

test('doctor: reports whether the sitter started at the last boot and whether BusyBox cron self-heal is installed (#47)', () => {
  const mac = { notify: { kind: 'ntfy' }, heartbeat: { url: 'x' }, kvm: { tls_sha256: 'AA' } };
  const check = (boot) => {
    const m = buildDoctor({ name: 'mini', mac, kvm: KVM, sit: { via: 'ssh kvm', status: status(boot === undefined ? {} : { boot }) }, now: NOW });
    return { m, out: plain(m) };
  };

  // Started promptly via init, cron self-heal, or systemd: green, nothing to do.
  const viaInit = check({ init: 'busybox', started: true, at_boot: true, start_uptime_sec: 18, via: 'init', cron_heal: true });
  assert.match(viaInit.out, /● sitter started at the last boot \(18 s after boot, via init\)/);
  assert.equal(viaInit.m.todo.length, 0);

  const viaCron = check({ init: 'busybox', started: true, at_boot: true, start_uptime_sec: 74, via: 'cron', cron_heal: true });
  assert.match(viaCron.out, /● sitter started at the last boot \(74 s after boot, via cron self-heal\)/);
  assert.equal(viaCron.m.todo.length, 0);

  const viaSystemd = check({ init: 'systemd', started: true, at_boot: true, start_uptime_sec: 14, via: 'systemd' });
  assert.match(viaSystemd.out, /● sitter started at the last boot \(14 s after boot, via systemd\)/);
  assert.equal(viaSystemd.m.todo.length, 0);

  // Started at boot via init, but BusyBox cron self-heal is missing: warn + adopt todo.
  const noHeal = check({ init: 'busybox', started: true, at_boot: true, start_uptime_sec: 20, via: 'init', cron_heal: false });
  assert.match(noHeal.out, /● sitter started at the last boot \(20 s after boot, via init\)/);
  assert.match(noHeal.out, /! no cron self-heal for the sitter at boot/);
  assert.ok(noHeal.m.todo.some((t) => t.cmd === 'housesitter adopt mini'));

  // Late/manual start after boot without cron self-heal: warn + adopt todo.
  const lateNoHeal = check({ init: 'busybox', started: true, at_boot: false, start_uptime_sec: 480, via: null, cron_heal: false });
  assert.match(lateNoHeal.out, /! sitter did NOT start at the last boot \(first started 8 min after boot\)/);
  assert.match(lateNoHeal.out, /! no cron self-heal for the sitter at boot/);
  assert.ok(lateNoHeal.m.todo.some((t) => t.cmd === 'housesitter adopt mini'));

  // Late/manual start when cron self-heal IS already installed: warns honestly, no bogus adopt todo.
  const lateWithHeal = check({ init: 'busybox', started: true, at_boot: false, start_uptime_sec: 480, via: null, cron_heal: true });
  assert.match(lateWithHeal.out, /! sitter did NOT start at the last boot \(first started 8 min after boot; cron self-heal is installed\)/);
  assert.equal(lateWithHeal.m.todo.length, 0);

  // Still not started 8 min after boot: bad + adopt todo when cron_heal is missing.
  const neverStarted = check({ init: 'busybox', started: false, at_boot: false, uptime_sec: 480, cron_heal: false });
  assert.match(neverStarted.out, /✗ sitter did NOT start at the last boot \(KVM up 8 min\)/);
  assert.ok(neverStarted.m.todo.some((t) => t.cmd === 'housesitter adopt mini'));

  // Freshly booted (within boot window) or freshly adopted before first reboot: neutral pending, no todo.
  const booting = check({ init: 'busybox', started: false, at_boot: null, uptime_sec: 30, cron_heal: true });
  assert.match(booting.out, /○ sitter has not started yet \(KVM booted 30 s ago\)/);
  assert.equal(booting.m.todo.length, 0);

  const adopted = check({ init: 'busybox', started: true, at_boot: false, start_uptime_sec: 172800, via: 'adopt', cron_heal: true });
  assert.match(adopted.out, /○ sitter boot start not proven yet \(started by adopt, 2 days after boot; cron self-heal is installed\)/);
  assert.equal(adopted.m.todo.length, 0);

  // Older sitter without `boot` field: says nothing and adds no warnings or todos.
  const older = check(undefined);
  assert.doesNotMatch(older.out, /last boot|cron self-heal|boot start/);
  assert.equal(older.m.todo.length, 0);
});

test('doctor: each outbox token, the Mac\'s and the KVM\'s, says when GitHub will stop taking it', () => {
  const run = (kvmTok, macTok) => plain(buildDoctor({ name: 'mini', mac: { outbox: { gist: 'g' } }, kvm: KVM, sit: { via: 'ssh kvm', status: status({ outbox_token: kvmTok }) }, now: NOW, outboxToken: macTok }));
  const ok = run({ expires: null, rejected: null }, { expires: null, rejected: null });
  assert.match(ok, /the KVM's GitHub token for the outbox: no expiry/);
  assert.match(ok, /this Mac's GitHub token for the outbox: no expiry/);
  const soon = run({ expires: '2026-11-16 18:13:00 UTC', rejected: null }, { expires: '2027-06-01 00:00:00 UTC', rejected: null });
  assert.match(soon, /! the KVM's GitHub token for the outbox expires in 7 days \(Nov 16\)/);
  assert.match(soon, /● this Mac's GitHub token for the outbox expires Jun 1, 2027/);
  const dead = run({ expires: null, rejected: 401 }, { expires: null, rejected: 401 });
  assert.match(dead, /✗ the KVM's GitHub token for the outbox: refused \(HTTP 401\), expired or revoked/);
  assert.match(dead, /housesitter secret mini outbox-token --kvm/);
  assert.match(dead, /✗ this Mac's GitHub token for the outbox: refused/);
  assert.doesNotMatch(plain(buildDoctor({ name: 'mini', mac: {}, kvm: KVM, sit: { via: 'ssh kvm', status: status() }, now: NOW })), /outbox:|for the outbox/, 'no outbox, no line; an older sitter says nothing');
});
