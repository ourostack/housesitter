// The CLI, the Reins layer, the demo and the config, end to end without hardware.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as R from '../src/reins.mjs';
import { night } from '../src/demo.mjs';
import { parseRef, secretStore, macConfig } from '../src/config.mjs';
import { sitterClient, describeStatus } from '../src/sitter.mjs';
import { startMock } from '../scripts/xray-mock.mjs';
import { fakeJpeg } from '../src/fake.mjs';

const BIN = fileURLToPath(new URL('../bin/housesitter.mjs', import.meta.url));
const scratchRoot = process.env.TMPDIR; // the sandbox setup.mjs removes
const scratch = fs.mkdtempSync(path.join(scratchRoot, 'cli-'));
const cli = (args, env = {}) => spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', env: { ...process.env, HOUSESITTER_CONFIG: path.join(scratch, 'config.json'), ...env } });

test('demo: two incidents fixed by itself, one message for the one it could not fix', async () => {
  const { incidents, world } = await night();
  assert.deepEqual(incidents.map((i) => i.fixed), [true, true, false]);
  assert.equal(world.st.unlocked, 2);
  const r = cli(['demo', 'night', '--json']);
  assert.equal(r.status, 0);
  assert.equal(JSON.parse(r.stdout).rehearsal, true);
  const real = JSON.parse(cli(['demo', '--json']).stdout);
  assert.equal(real.replay, '2026-11-08');
  assert.deepEqual(real.steps.map((s) => s.kind), ['prompt_like', 'desktop', 'prompt_like', 'prompt_like', 'desktop', 'prompt_like', 'prompt_like']);
  assert.equal(real.steps.at(-1).key, 'handsoff');
});

// A clone that has not run `npm install` has no @ouro.bot/hackamore: this hook makes it unresolvable.
const NO_HACKAMORE = `data:text/javascript,${encodeURIComponent(`import { register } from 'node:module';
register('data:text/javascript,' + encodeURIComponent("export async function resolve(s, c, n) { if (s.startsWith('@ouro.bot/hackamore')) throw Object.assign(new Error(\\"Cannot find package '@ouro.bot/hackamore' imported from reins\\"), { code: 'ERR_MODULE_NOT_FOUND' }); return n(s, c); }"));`)}`;
const bare = (args, config = path.join(scratch, 'config.json')) => spawnSync(process.execPath, ['--import', NO_HACKAMORE, BIN, ...args], { encoding: 'utf8', env: { ...process.env, HOUSESITTER_CONFIG: config } });

test('CLI without hackamore installed: everything but ls and do still runs, and ls and do say what to install', () => {
  assert.match(bare(['help']).stdout, /demo +the real evening/);
  assert.equal(JSON.parse(bare(['demo', 'night', '--json']).stdout).rehearsal, true);
  const config = path.join(scratch, 'bare.json');
  fs.writeFileSync(config, JSON.stringify({ macs: { studio: { kvm: { endpoints: [] } } } }));
  const r = bare(['ls', 'studio'], config);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /ls and do need @ouro\.bot\/hackamore.*npm install/);
});

test('CLI: help, adopt --fake, and refusal exit codes', () => {
  assert.match(cli(['help']).stdout, /demo +the real evening/);
  const a = cli(['adopt', 'studio', '--fake', '--json']);
  assert.equal(a.status, 0, a.stderr);
  assert.equal(JSON.parse(a.stdout).fake, true);
  const u = cli(['status', 'nowhere', '--json']);
  assert.equal(u.status, 2);
  assert.equal(JSON.parse(u.stdout).code, 'input-invalid');
  assert.equal(cli(['frobnicate', 'x']).status, 2);
});

test('calendar check dry run does not fall through to an app restart or create state', (t) => {
  const home = fs.mkdtempSync(path.join(scratch, 'calendar-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(home, 'Library', 'LaunchAgents'), { recursive: true });
  const r = cli(['restart-copilot', '--calendar-jobs', '--dry-run', '--json'], { HOME: home });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).decisions[0].reason, 'no LaunchAgent plists');
  // It looks for prompts only where no heartbeat job is loaded to do it.
  const heartbeat = spawnSync('/bin/launchctl', ['list', 'bot.ouro.housesitter.heartbeat']).status === 0;
  assert.equal(JSON.parse(r.stdout).prompts === null, heartbeat);
  assert.equal(fs.existsSync(path.join(home, 'Library', 'Caches')), false);
});

test('Reins: only what is possible now; inputs validated with a JSON path', async () => {
  const kvm = { video: { online: true }, hid: { keyboard_online: true } };
  const healthy = R.screen('studio', { kvm, sitter: { state: 'healthy', at: Date.now(), can: { unlock: true, plug: true } } });
  const names = healthy.actions.map((a) => a.name);
  assert.ok(names.includes('left_click') && names.includes('power_cycle') && !names.includes('unlock'));
  const fv = R.screen('studio', { kvm, sitter: { state: 'filevault', at: Date.now(), can: { unlock: true } } });
  assert.ok(fv.actions.some((a) => a.name === 'unlock'));
  await assert.rejects(R.run('studio', 'unlock', {}, { scr: healthy }), (e) => e.code === 'action-unavailable' && e.available.includes('screenshot'));
  await assert.rejects(R.run('studio', 'left_click', { coordinate: [1] }, { scr: healthy }), (e) => e.code === 'input-invalid' && e.path === '$.coordinate');
  const sitter = { op: async (op) => ({ ok: true, result: `did ${op}`, via: 'ssh kvm' }) };
  assert.equal((await R.run('studio', 'unlock', {}, { scr: fv, sitter })).result, 'did unlock');
});

test('do screenshot is read-only; acting and unknown actions still require why', async () => {
  const probe = net.createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise((resolve, reject) => probe.close((e) => e ? reject(e) : resolve()));
  const home = fs.mkdtempSync(path.join(scratch, 'fake-kvm-'));
  const server = await startMock({ home, port });
  const run = (args) => new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [BIN, ...args], { env: { ...process.env, HOME: home, HOUSESITTER_CONFIG: path.join(home, '.config', 'housesitter', 'config.json') } });
    let stdout = '', stderr = '';
    p.stdout.on('data', (b) => { stdout += b; });
    p.stderr.on('data', (b) => { stderr += b; });
    p.on('error', reject);
    p.on('close', (status) => resolve({ status, stdout, stderr }));
  });
  try {
    const direct = await run(['screenshot', 'mock', '--out', path.join(home, 'direct.jpg'), '--json']);
    assert.equal(direct.status, 0, direct.stderr);
    assert.equal(JSON.parse(direct.stdout).width, 1920);
    const generic = await run(['do', 'mock', 'screenshot', '--json']);
    assert.equal(generic.status, 0, generic.stderr || generic.stdout);
    assert.equal(JSON.parse(generic.stdout).ok, true);
    for (const action of ['left_click', 'unlock', 'not-an-action']) {
      const refused = await run(['do', 'mock', action]);
      assert.equal(refused.status, 2, refused.stderr);
      assert.match(refused.stderr, /needs --why/);
    }
    const forged = await run(['do', 'mock', 'screenshot', '{"action":"left_click","coordinate":[1,1]}', '--json']);
    assert.notEqual(forged.status, 0);
    assert.equal(JSON.parse(forged.stdout).code, 'input-invalid');
  } finally {
    await new Promise((resolve, reject) => server.close((e) => e ? reject(e) : resolve()));
  }
});

test('real CLI look and screenshot use only passive outbox capture, and still read the screen of an older sitter', () => {
  const home = fs.mkdtempSync(path.join(scratch, 'passive-cli-'));
  const config = path.join(home, 'config.json');
  const log = path.join(home, 'calls.jsonl');
  fs.writeFileSync(config, JSON.stringify({ macs: { mock: { outbox: { gist: 'fixture', inbox: 'fixture-in', token: 'env:FAKE_OUTBOX_TOKEN' } } } }));
  const jpeg = fakeJpeg(960, 540).toString('base64');
  const loader = `
    import fs from 'node:fs';
    let command;
    globalThis.fetch = async (url, opts = {}) => {
      if (!String(url).startsWith('https://api.github.com/gists/fixture')) throw new Error('unexpected network request');
      if (opts.method === 'PATCH') {
        command = JSON.parse(JSON.parse(opts.body).files['mock.cmd.json'].content);
        fs.appendFileSync(process.env.FAKE_CALL_LOG, JSON.stringify(command) + '\\n');
        return new Response('{}', { status: 200 });
      }
      const reply = process.env.FAKE_LEGACY && command.op !== 'screenshot'
        ? { re: command.id, ok: false, code: 'action-unavailable', result: "unknown op 'observe_screen'" }
        : { re: command.id, ok: true, result: { frame: 'f2.123.cells.live.tag', real: { width: 1920, height: 1080 }, observation: { reads_as: 'desktop', from: 'kvm' } } };
      return new Response(JSON.stringify({ files: {
        'mock.reply.json': { content: JSON.stringify(reply) },
        'mock.screen.jpg.b64': { content: ${JSON.stringify(jpeg)} }
      } }), { status: 200, headers: { etag: '"fixture"' } });
    };
  `;
  const opts = `--import=data:text/javascript,${encodeURIComponent(loader)}`;
  const env = { HOME: home, NODE_OPTIONS: opts, FAKE_OUTBOX_TOKEN: 'synthetic', FAKE_CALL_LOG: log };
  for (const [args, old] of [[['look', 'mock', '--json'], false], [['screenshot', 'mock', '--out', path.join(home, 'shot.jpg'), '--json'], false], [['look', 'mock', '--json'], true], [['screenshot', 'mock', '--out', path.join(home, 'old.jpg'), '--json'], true]]) {
    const r = cli(args, { ...env, HOUSESITTER_CONFIG: config, ...(old ? { FAKE_LEGACY: '1' } : {}) });
    assert.equal(r.status, 0, r.stderr || r.stdout);
    assert.equal(JSON.parse(r.stdout).older_sitter, old || undefined);
  }
  const calls = fs.readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  // Never the older sitter's own look: that ran a pass that could act on the Mac.
  assert.deepEqual(calls.map((c) => c.op), ['observe_screen', 'observe_screen', 'observe_screen', 'screenshot', 'observe_screen', 'screenshot']);
  for (const call of calls) {
    assert.equal(call.args.expected_mac, 'mock');
  }
});

test('a click in one command lands where the point was read in the screenshot an earlier command took', () => {
  const home = fs.mkdtempSync(path.join(scratch, 'click-cli-'));
  const config = path.join(home, 'config.json');
  const log = path.join(home, 'calls.jsonl');
  fs.writeFileSync(config, JSON.stringify({ macs: { mock: { outbox: { gist: 'fixture', inbox: 'fixture-in', token: 'env:FAKE_OUTBOX_TOKEN' } } } }));
  const jpegs = Object.fromEntries([[2560, 1440], [1280, 720]].map(([w, h]) => [w, fakeJpeg(w, h).toString('base64')]));
  const loader = `
    import fs from 'node:fs';
    let command;
    globalThis.fetch = async (url, opts = {}) => {
      if (!String(url).startsWith('https://api.github.com/gists/fixture')) throw new Error('unexpected network request');
      if (opts.method === 'PATCH') {
        command = JSON.parse(JSON.parse(opts.body).files['mock.cmd.json'].content);
        fs.appendFileSync(process.env.FAKE_CALL_LOG, JSON.stringify(command) + '\\n');
        return new Response('{}', { status: 200 });
      }
      const reply = { re: command.id, ok: true, result: { frame: 'f2.123.cells.live.tag', real: { width: 2560, height: 1440 } } };
      return new Response(JSON.stringify({ files: {
        'mock.reply.json': { content: JSON.stringify(reply) },
        'mock.screen.jpg.b64': { content: ${JSON.stringify(jpegs)}[command.args.width] || '' }
      } }), { status: 200, headers: { etag: '"fixture"' } });
    };
  `;
  const env = { HOME: home, NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(loader)}`, FAKE_OUTBOX_TOKEN: 'synthetic', FAKE_CALL_LOG: log, HOUSESITTER_CONFIG: config };
  const as = (actor, ...args) => cli([...args, '--json'], { ...env, HOUSESITTER_ACTOR: actor });
  const click = (actor, x, y) => as(actor, 'click', 'mock', x, y, '--why', 'a test');
  const clicks = () => fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((c) => c.op === 'click').map(({ args: { x, y, w, h } }) => [x, y, w, h]);
  const good = (r) => { assert.equal(r.status, 0, r.stderr || r.stdout); return JSON.parse(r.stdout); };

  assert.equal(good(as('one', 'screenshot', 'mock', '--max-width', '2560')).width, 2560);
  assert.equal(good(as('two', 'screenshot', 'mock')).width, 1280); // another session's picture changes nothing for the first
  assert.deepEqual(good(click('one', '1457', '881')).picture, { width: 2560, height: 1440 });
  good(click('two', '640', '360'));
  good(as('two', 'computer', 'mock', '{"action":"screenshot","max_width":2560}', '--why', 'a test'));
  good(as('two', 'computer', 'mock', '{"action":"left_click","coordinate":[640,360]}', '--why', 'a test'));
  assert.deepEqual(clicks(), [[1457, 881, 2560, 1440], [1280, 720, 2560, 1440], [640, 360, 2560, 1440]]);

  assert.notEqual(as('two', 'screenshot', 'mock', '--out', path.join(home, 'no-such-folder', 'x.jpg')).status, 0);
  good(click('two', '2000', '1000')); // the picture that wasn't saved was 1280 wide: nobody read a point in it
  assert.deepEqual(clicks().at(-1), [2000, 1000, 2560, 1440]);

  good(as('one', 'screenshot', 'mock'));
  const off = click('one', '1457', '881');
  assert.equal(off.status, 2);
  assert.match(off.stdout + off.stderr, /off the 1280x720 screenshot.*picture of another size/);
  const none = click('three', '10', '10');
  assert.equal(none.status, 2);
  assert.match(none.stdout + none.stderr, /taken no screenshot of mock/);
  assert.equal(clicks().length, 4, 'a refused click is never sent');
});

test('Reins: the schema check is hackamore\'s, so the two answer a bad input alike', async () => {
  const H = await import('@ouro.bot/hackamore/schema');
  assert.equal(R.validate, H.validate);
  const point = { type: 'array', items: { type: 'integer', minimum: 0 }, minItems: 2, maxItems: 2 };
  assert.equal(R.validate(point, [3, 4]), null);
  assert.equal(R.validate(point, [3, -1]).path, '$[1]');
});

test('config: secret references, never values', () => {
  assert.deepEqual(parseRef('keychain:housesitter/studio-mac'), { kind: 'keychain', service: 'housesitter', account: 'studio-mac' });
  assert.throws(() => parseRef('hunter2'), /not a secret reference/);
  const f = path.join(scratch, 'pw');
  fs.writeFileSync(f, 'from-a-file\n');
  const s = secretStore({ env: { PW: 'from-env' } });
  assert.deepEqual([0, 44, 36].map((status) => secretStore({ run: () => ({ status, stdout: 'x\n' }) }).look('keychain:a/b')), [true, false, null]);
  assert.deepEqual([s.look('env:PW'), s.look('env:NOPE')], [true, false]);
  assert.equal(s.get('env:PW'), 'from-env');
  assert.equal(s.get(`file:${f}`), 'from-a-file');
  assert.equal(s.get('env:NOPE'), null);
});

test('config: a Mac answers to its config name, hostname and tailnet name; an unknown one is refused with the names and the add command', () => {
  const cfg = { macs: { studio: { watch: { by: 'Adas-Mac-Studio' } }, laptop: {} } };
  for (const n of ['studio', 'adas-mac-studio', 'Adas-Mac-Studio.local', 'adas-mac-studio.tail-net.ts.net', 'adas-mac-studio.tail-net.ts.net.']) assert.equal(macConfig(n, cfg).name, 'studio', n);
  assert.equal(macConfig('laptop.tail-net.ts.net', cfg).name, 'laptop');
  for (const n of ['ghost', 'adas-mac-studio.example.com', 'constructor']) assert.throws(() => macConfig(n, cfg), /name one of the Macs in the config: studio \(Adas-Mac-Studio\), laptop \(to use its hostname, set its watch\.by\); or add it: housesitter adopt <mac> --address/, n);
  assert.throws(() => macConfig('ghost', { macs: {} }), /Fix: add it: housesitter adopt/);
  const shared = { macs: { a: { watch: { by: 'host' } }, b: { watch: { by: 'host' } } } };
  assert.throws(() => macConfig('host', shared), /no Mac called "host"/, 'two Macs with one hostname: never guess');
});

test('a command given a hostname runs under the config name', () => {
  const file = path.join(scratch, 'hostnames.json');
  fs.writeFileSync(file, JSON.stringify({ macs: { studio: { watch: { by: 'adas-mac-studio' } } } }));
  const r = spawnSync(process.execPath, [BIN, 'status', 'adas-mac-studio.tail-net.ts.net', '--local', '--json'], { encoding: 'utf8', env: { ...process.env, HOUSESITTER_CONFIG: file, HOME: scratch } });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).name, 'studio');
});

test('sitter client: SSH first, the outbox when SSH times out, and a readable status', async () => {
  const calls = [];
  const mac = { name: 'studio', kvm: { endpoints: [{ url: 'https://kvm.local' }] }, outbox: { gist: 'g', inbox: 'i' } };
  const ssh = async (cmd) => { calls.push(cmd); return { status: 0, stdout: JSON.stringify({ ok: true, result: 'typed the password at the filevault prompt (slow mode)' }) }; };
  const c = sitterClient(mac, { deps: { ssh, gh: { get: async () => ({ body: {} }), put: async () => ({}) }, secrets: { get: () => null } } });
  assert.deepEqual(c.routes.map((r) => r.via), ['ssh kvm.local', 'outbox (GitHub)']);
  const r = await c.op('unlock');
  assert.ok(r.ok);
  assert.match(calls[0], /sitter\.py do unlock$/);
  await c.op('unlock', { slow: true });
  assert.match(calls[1], /sitter\.py do unlock '\{"slow":true\}'$/);
  // A watch-only key (authorized_keys command="sitter.py watch-only") lets through `do status` exactly, so status sends no JSON.
  await c.status();
  assert.match(calls[2], /sitter\.py do status$/);
  assert.match(describeStatus('studio', { state: 'healthy', at: Date.now(), obs: { video: true }, can: { unlock: true } }), /studio is healthy/);
});

// Every --json path writes exactly one JSON line on stdout, so callers can JSON.parse(stdout) whatever happened.
test('restart-copilot --json: launchctl failure and a busy restart each emit one JSON object', () => {
  const home = fs.mkdtempSync(path.join(scratch, 'home-'));
  const fake = path.join(scratch, 'fake-launchctl.sh');
  fs.writeFileSync(fake, '#!/bin/sh\necho "Bootstrap failed: 5: Input/output error" >&2\nexit 5\n', { mode: 0o755 });
  const env = { HOME: home, HOUSESITTER_LAUNCHCTL: fake };

  const failed = cli(['restart-copilot', '--detach', '--json', '--why', 'regression test'], env);
  assert.equal(failed.status, 1);
  assert.equal(failed.stdout.trim().split('\n').length, 1);
  const f = JSON.parse(failed.stdout);
  assert.equal(f.ok, false);
  assert.equal(f.code, 'action-failed');
  assert.match(f.message, /launchctl would not load it: .*Input\/output error/);

  const dir = path.join(home, 'Library', 'Caches', 'housesitter', 'restart-copilot');
  fs.mkdirSync(dir, { recursive: true });
  const now = new Date().toISOString();
  fs.writeFileSync(path.join(dir, 'status.json'), JSON.stringify({ state: 'running', step: 'quitting', started: now, updated: now }));
  const busy = cli(['restart-copilot', '--detach', '--json', '--why', 'regression test'], env);
  assert.equal(busy.status, 2);
  assert.equal(busy.stdout.trim().split('\n').length, 1);
  const b = JSON.parse(busy.stdout);
  assert.equal(b.ok, false);
  assert.equal(b.code, 'action-unavailable');
  assert.match(b.message, /already running/);
});

test('outbox: timing out does not give a delayed command a new lifetime', async () => {
  const { send } = await import('../src/outbox.mjs');
  const start = 1800000000000;
  let now = start, command;
  const gh = { put: async (_, files) => { now += 310000; command = JSON.parse(files['studio.cmd.json']); } };
  const result = await send('studio', { gist: 'g', inbox: 'i' }, gh, 'status', {}, { now: () => now });
  assert.equal(result.code, 'timeout');
  assert.equal(command.at + command.ttl_ms, start + 300000);
});

// As a real gist answered on 2026-12-27: about 900 KB for all its files together, so the small file after a big picture came back empty.
test('outbox: a picture, and the status after it, arrive whole when GitHub cuts the gist off', async () => {
  const { gistClient, readStatus, send } = await import('../src/outbox.mjs');
  const { passivePicture } = await import('../src/hands.mjs');
  const o = { gist: 'g', inbox: 'i' }, picture = 'mock.screen.jpg.b64', none = async () => {};
  const jpg = fakeJpeg(3840, 2160);
  const image = Buffer.concat([jpg.subarray(0, -2), Buffer.alloc(940000, 7), jpg.subarray(-2)]);
  const raws = [];
  let texts, refuse;
  const fetchFn = async (url, { method, headers, body } = {}) => {
    if (method === 'PATCH') {
      const { id } = JSON.parse(JSON.parse(body).files['mock.cmd.json'].content);
      texts = { 'mock.reply.json': JSON.stringify({ re: id, ok: true, result: { file: picture, frame: 'f2.123.cells.live.tag' } }), [picture]: image.toString('base64'), 'mock.sitter.json': '{"at":5}' };
      return new Response('{}');
    }
    const file = Object.keys(texts || {}).find((n) => url === `https://raw.test/${n}`);
    if (file) {
      raws.push(file);
      assert.equal(headers.Authorization, undefined, 'the token goes only to the API');
      const answer = refuse?.(file, raws.filter((n) => n === file).length);
      return answer || new Response(texts[file]);
    }
    let left = 921592;
    const files = Object.fromEntries(Object.entries(texts).map(([n, t]) => {
      const content = t.slice(0, left);
      left -= content.length;
      return [n, { content, size: t.length, truncated: content.length < t.length, raw_url: `https://raw.test/${n}` }];
    }));
    return new Response(JSON.stringify({ files }), { headers: { etag: '"1"' } });
  };
  const gh = gistClient({ token: 't', fetchFn });
  const look = async () => passivePicture(await send('mock', o, gh, 'observe_screen', {}, { sleep: none }), 'mock');

  assert.deepEqual((await look()).image, image);
  assert.deepEqual(raws, [picture], 'nothing else is fetched');
  assert.deepEqual(await readStatus('mock', o, gh), { at: 5 });

  raws.length = 0;
  refuse = (file, n) => n === 1 && new Response('busy', { status: 503 });
  assert.deepEqual((await look()).image, image, 'one failed fetch is tried again');

  for (const [answer, why] of [[() => new Response('', { status: 503 }), /HTTP 503/], [() => new Response('half'), /4 of \d+ bytes came/]]) {
    refuse = answer;
    await assert.rejects(look(), (e) => /did not arrive whole.*cut mock.screen.jpg.b64 off.*video is not the problem/.test(e.message) && why.test(e.message) && !/check video/.test(e.message));
    await assert.rejects(readStatus('mock', o, gh, { sleep: none }), /cut mock.sitter.json off/);
  }
});

test('outbox client: records the token expiry GitHub reports, and a refusal', async () => {
  const { gistClient } = await import('../src/outbox.mjs');
  const res = (status, headers = {}) => ({ status, headers: new Headers(headers), json: async () => ({ message: 'Bad credentials' }) });
  let next = res(200, { 'github-authentication-token-expiration': '2027-01-01 00:00:00 UTC' });
  const gh = gistClient({ token: 't', fetchFn: async () => next });
  await gh.get('g');
  assert.deepEqual(gh.seen, { expires: '2027-01-01 00:00:00 UTC', rejected: null });
  next = res(401);
  await assert.rejects(gh.get('g'), /HTTP 401/);
  assert.deepEqual(gh.seen, { expires: null, rejected: 401 });
});
