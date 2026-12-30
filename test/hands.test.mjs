// Eyes and hands: the pixel driver over a pretend KVM, both transports, and Anthropic computer-use input.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { driver, directTransport, outboxTransport, outboxWaitMs, open, Refusal, SNAPSHOT_PATH, shrinkJpeg } from '../src/hands.mjs';
import { makeClient } from '../src/kvmd.mjs';
import { fakeWorld, fakeJpeg } from '../src/fake.mjs';
import { absPoint, keyNames, looksSecret } from '../src/keys.mjs';
import { frameSource } from '../src/frames.mjs';

// The Mac's own resizing (sips), played by drawing the fake picture at the asked width.
const fakeShrink = (img, maxWidth) => { const s = { width: img.readUInt16BE(img.indexOf(Buffer.from([0xff, 0xc0])) + 7) }; return maxWidth && s.width > maxWidth ? fakeJpeg(maxWidth, Math.round((maxWidth * img.readUInt16BE(img.indexOf(Buffer.from([0xff, 0xc0])) + 5)) / s.width)) : img; };
const kvm = (opts) => {
  const w = fakeWorld(opts);
  const c = makeClient({ base: w.url, pin: w.pin, password: w.st.adminPassword, request: w.request, warm: false });
  return { w, c, mac: driver(directTransport(c, { shrink: fakeShrink })) };
};

test('every screenshot asks kvmd the same plain snapshot, whatever the size asked: never a preview size', async () => {
  const { c, mac } = kvm({ resolution: [2560, 1440] });
  const asked = [];
  const raw = c.raw.bind(c);
  c.raw = (method, p, o) => { asked.push(p); return raw(method, p, o); };
  for (const maxWidth of [undefined, 1280, 960, 640]) await mac.screenshot({ maxWidth });
  await mac.computer({ action: 'screenshot' });
  const snaps = asked.filter((p) => p.includes('/streamer/snapshot'));
  assert.equal(snaps.length, 5);
  assert.deepEqual([...new Set(snaps)], [SNAPSHOT_PATH]);
  assert.equal(SNAPSHOT_PATH, '/api/streamer/snapshot?allow_offline=1');
});

test('shrinkJpeg: the Mac\'s sips does the resizing; elsewhere, or on failure, the picture as it is', () => {
  const big = fakeJpeg(2560, 1440);
  const calls = [];
  const run = (cmd, args) => { calls.push([cmd, ...args]); return { status: 1 }; };
  assert.equal(shrinkJpeg(big, 1280, { run, platform: 'linux' }), big);
  assert.equal(shrinkJpeg(big, 4000, { run, platform: 'darwin' }), big, 'already fits');
  assert.equal(calls.length, 0);
  assert.equal(shrinkJpeg(big, 1280, { run, platform: 'darwin' }), big, 'sips failed: as it is');
  assert.equal(calls[0][0], '/usr/bin/sips');
  assert.equal(calls[0][calls[0].indexOf('--resampleWidth') + 1], '1280');
});

test('a shrunk screenshot maps clicks back to the real resolution', async () => {
  const { w, mac } = kvm({ resolution: [2560, 1440] });
  const s = await mac.screenshot({ maxWidth: 1280 });
  assert.deepEqual([s.width, s.height, s.real.width, s.real.height], [1280, 720, 2560, 1440]);
  await mac.click(640, 360);
  assert.deepEqual(w.st.clicks[0].at, absPoint(1280, 720, 2560, 1440));
  await assert.rejects(mac.click(1280, 10), (e) => e instanceof Refusal && e.code === 'input-invalid');
});

test('with a size carried over from another process, a click maps from it, and with none it is refused', async () => {
  const w = fakeWorld({ resolution: [2560, 1440] });
  const c = makeClient({ base: w.url, pin: w.pin, password: w.st.adminPassword, request: w.request, warm: false });
  const command = (kept) => driver(directTransport(c, { shrink: fakeShrink }), { last: { read: () => kept } });
  await assert.rejects(command(null).click(1, 1), (e) => e.code === 'input-invalid' && /taken no screenshot/.test(e.message));
  const first = command(null);
  await first.screenshot({ maxWidth: 1280 });
  await command(first.picture).click(640, 360);
  assert.deepEqual(w.st.clicks.map((x) => x.at), [absPoint(1280, 720, 2560, 1440)]);
});

test('type refuses secrets; keys take xdotool-style names', async () => {
  const { w, mac } = kvm();
  await mac.type('hello world');
  assert.deepEqual(w.st.typed, ['hello world']);
  await assert.rejects(mac.type('ghp_abcdefghijklmnop1234'), /looks like a password/);
  await assert.rejects(mac.type('Tr0ub4dor&3xyz'), /looks like a password/);
  assert.equal(looksSecret('open the Terminal app'), false);
  await mac.key('ctrl+shift+4');
  await mac.key('Return');
  assert.deepEqual(w.st.keys, ['ControlLeft,ShiftLeft,Digit4', 'Enter']);
  assert.deepEqual(keyNames('super+space'), ['MetaLeft', 'Space']);
  assert.throws(() => keyNames('cmd+??'), /unknown key/);
});

test('computer(): Anthropic actions in, a tool_result-shaped answer out', async () => {
  const { w, mac } = kvm();
  const shot = await mac.computer({ action: 'screenshot' });
  assert.equal(shot.type, 'image');
  assert.equal(shot.source.media_type, 'image/jpeg');
  await mac.computer({ action: 'double_click', coordinate: [100, 100] });
  assert.equal(w.st.clicks.length, 2);
  await mac.computer({ action: 'scroll', coordinate: [10, 10], scroll_direction: 'down', scroll_amount: 5 });
  assert.deepEqual(w.st.wheel.at(-1), [0, -5]);
  await mac.computer({ action: 'left_click_drag', start_coordinate: [1, 1], coordinate: [50, 50] });
  assert.equal((await mac.computer({ action: 'cursor_position' })).text, 'X=50,Y=50');
  await assert.rejects(mac.computer({ action: 'hold_key' }), (e) => e.code === 'action-unavailable' && e.available.includes('left_click'));
});

test('outbox transport: the sitter maps pixels; refusals keep their codes', async () => {
  const sent = [];
  const send = async (op, args) => {
    sent.push({ op, args });
    if (op === 'observe_screen') return { ok: true, result: { real: { width: 1920, height: 1080 }, frame: 'f2.123.cells.live.tag' }, files: { 'studio.screen.jpg.b64': { content: fakeJpeg(960, 540).toString('base64') } } };
    if (op === 'type') return { ok: false, code: 'input-invalid', result: 'args.text: 1-2000 characters' };
    return { ok: true, result: 'done' };
  };
  const mac = driver(outboxTransport('studio', { send }));
  await mac.screenshot({ maxWidth: 960 });
  assert.deepEqual(sent[0], { op: 'observe_screen', args: { width: 960, expected_mac: 'studio' } });
  await mac.click(480, 270);
  assert.deepEqual(sent[1], { op: 'click', args: { x: 960, y: 540, w: 1920, h: 1080, button: 'left', double: false, count: 1 } });
  await assert.rejects(mac.type('x'), (e) => e.code === 'input-invalid');
  await assert.rejects(mac.move(1, 1), (e) => e.code === 'action-unavailable');
});

test('a screenshot carries the frame id through, so a caller can tell a live picture from an offline one', async () => {
  const shot = (frame) => async (op) => (op === 'observe_screen'
    ? { ok: true, result: { real: { width: 1920, height: 1080 }, frame }, files: { 'studio.screen.jpg.b64': { content: fakeJpeg(960, 540).toString('base64') } } }
    : { ok: true, result: 'done' });
  const live = await driver(outboxTransport('studio', { send: shot('f2.123.cells.live.deadbeef1234') })).screenshot({ maxWidth: 960 });
  assert.equal(live.frame, 'f2.123.cells.live.deadbeef1234');
  await assert.rejects(driver(outboxTransport('studio', { send: shot('f2.123.cells.offline.deadbeef1234') })).screenshot({ maxWidth: 960 }), (e) => e.code === 'action-failed');
  const older = async (op) => (op === 'screenshot' ? shot('f2.123.cells.live.deadbeef1234')('observe_screen') : { ok: false, code: 'action-unavailable', result: `unknown op '${op}'` });
  assert.equal((await driver(outboxTransport('studio', { send: older })).screenshot({ maxWidth: 960 })).width, 960, 'a sitter from before observe_screen still shows the screen');
  const truncated = Buffer.from('ffd8ffc0000b080010001001011100ffd9', 'hex').toString('base64');
  await assert.rejects(driver(outboxTransport('studio', { send: async () => ({ ok: true, result: { frame: 'f2.123.cells.live.tag' }, files: { 'studio.screen.jpg.b64': truncated } }) })).screenshot(), (e) => e.code === 'action-failed');
});

test('frameSource reads a frame id\'s source and time without trusting its signature', () => {
  assert.deepEqual(frameSource('f2.1734000000000.AQID.live.abc123def456'), { source: 'live', live: true, at: 1734000000000 });
  assert.deepEqual(frameSource('f2.1734000000000.AQID.offline.abc123def456'), { source: 'offline', live: false, at: 1734000000000 });
  for (const bad of [null, undefined, '', 'nope', 'f2.1.cells.sideways.tag', 'f3.1.cells.live.tag', 'f2.1.cells.live', 'f2.1.cells.live.tag.extra'])
    assert.equal(frameSource(bad), null, `${bad} is not a frame id`);
});

test('open(): direct first, the outbox when the KVM does not answer, and a pinned certificate', async () => {
  const w = fakeWorld();
  const mac = { name: 'studio', kvm: { endpoints: [{ label: 'LAN', url: w.url }], tls_sha256: w.pin, user: 'admin', admin_password: 'env:X' } };
  const d = await open('studio', { deps: { mac, request: w.request, password: () => w.st.adminPassword, warm: false } });
  assert.match(d.via, /^direct LAN/);
  const down = async () => { throw new Error('no route'); };
  const o = await open('studio', { deps: { mac: { ...mac, outbox: { gist: 'g', inbox: 'i' } }, request: down, password: () => 'x', send: async () => ({ ok: true }) } });
  assert.equal(o.via, 'outbox (GitHub)');
  await assert.rejects(open('studio', { deps: { mac, request: down, password: () => 'x' } }), (e) => e.code === 'action-failed');
});

test('a GLKVM snapshot that fails with 503, or with 500 as at 2560x1440, falls back to asking the sitter for the picture', async () => {
  for (const [status, W, H] of [[503, 1280, 720], [500, 2560, 1440]]) {
    const w = fakeWorld();
    const req = async (o) => (o.url.includes('/snapshot') ? { status, headers: {}, body: Buffer.alloc(0) } : w.request(o));
    const mac = { name: 'studio', kvm: { endpoints: [{ url: w.url }], tls_sha256: w.pin, user: 'admin' } };
    const ops = [];
    const sitter = { op: async (op, args) => { ops.push({ op, args }); return { ok: true, result: { real: { width: 1920, height: 1080 }, frame: 'f2.123.cells.live.tag' }, files: { 'studio.screen.jpg.b64': fakeJpeg(W, H).toString('base64') } }; } };
    const d = await open('studio', { transport: 'direct', deps: { mac, request: req, password: () => w.st.adminPassword, sitter, warm: false } });
    const s = await d.screenshot({ maxWidth: W });
    assert.deepEqual([s.width, s.real.width], [W, 1920]);
    assert.deepEqual(ops, [{ op: 'observe_screen', args: { width: W, expected_mac: 'studio' } }]);
  }
});

test('a failed direct capture asks an older sitter for its picture, never its acting look', async () => {
  const w = fakeWorld();
  const req = async (o) => (o.url.includes('/snapshot') ? { status: 503, headers: {}, body: Buffer.alloc(0) } : w.request(o));
  const mac = { name: 'studio', kvm: { endpoints: [{ url: w.url }], tls_sha256: w.pin, user: 'admin' } };
  const ops = [];
  const sitter = { op: async (op) => { ops.push(op); return { ok: false, code: 'action-unavailable', result: "unknown op 'observe_screen'" }; } };
  const d = await open('studio', { transport: 'direct', deps: { mac, request: req, password: () => w.st.adminPassword, sitter, warm: false } });
  await assert.rejects(d.screenshot({ maxWidth: 1280 }), (e) => e.code === 'action-unavailable');
  assert.deepEqual(ops, ['observe_screen', 'screenshot']);
  assert.equal(w.st.pointer, null);
});

test('a passive fallback without a JPEG is an explicit failure', async () => {
  const w = fakeWorld();
  const req = async (o) => (o.url.includes('/snapshot') ? { status: 503, headers: {}, body: Buffer.alloc(0) } : w.request(o));
  const mac = { name: 'studio', kvm: { endpoints: [{ url: w.url }], tls_sha256: w.pin, user: 'admin' } };
  const sitter = { op: async () => ({ ok: true, result: { frame: 'f2.123.cells.live.tag' }, files: {} }) };
  const d = await open('studio', { transport: 'direct', deps: { mac, request: req, password: () => w.st.adminPassword, sitter, warm: false } });
  await assert.rejects(d.screenshot({ maxWidth: 1280 }), (e) => e.code === 'action-failed' && /no live picture/.test(e.message));
  assert.equal(w.st.pointer, null);
});

test('a Comet at 2K hands back raw H.264 with a 200: the picture comes from the sitter, decoded on the KVM', async () => {
  const w = fakeWorld({ resolution: [2560, 1440] });
  const nal = Buffer.from([0, 0, 0, 1, 0x67, 0x64, 0, 0x33]);
  const req = async (o) => (o.url.includes('/snapshot') ? { status: 200, headers: {}, body: nal, fingerprint: w.pin } : w.request(o));
  const mac = { name: 'studio', kvm: { endpoints: [{ url: w.url }], tls_sha256: w.pin, user: 'admin' } };
  const sitter = { op: async () => ({ ok: true, result: { real: { width: 2560, height: 1440 }, frame: 'f2.123.cells.live.tag' }, files: { 'studio.screen.jpg.b64': fakeJpeg(2560, 1440).toString('base64') } }) };
  const d = await open('studio', { transport: 'direct', deps: { mac, request: req, password: () => w.st.adminPassword, sitter, warm: false } });
  const s = await d.screenshot({ maxWidth: 1280 });
  assert.deepEqual([s.width, s.real.width], [2560, 2560]);
  await d.click(1280, 720);
  assert.ok(w.st.pointer.every((v) => Math.abs(v) < 40), `the middle of a 2560x1440 picture is the middle of the screen (${w.st.pointer})`);
});

test('stream warm-up: a WebSocket upgrade over pinned TLS, held open until close()', async () => {
  const { streamWarm, withWarm, hasPicture } = await import('../src/kvmd.mjs');
  const { EventEmitter } = await import('node:events');
  const sent = [];
  const sock = Object.assign(new EventEmitter(), { getPeerCertificate: () => ({ raw: Buffer.from('cert') }), write: (d) => sent.push(d), destroy() { this.destroyed = true; } });
  const { fingerprint } = await import('../src/kvmd.mjs');
  const p = streamWarm({ base: 'https://kvm.local', pin: fingerprint(Buffer.from('cert')), password: 'pw', connect: () => { setImmediate(() => { sock.emit('secureConnect'); sock.emit('data', Buffer.from('HTTP/1.1 101 Switching Protocols\r\n\r\n')); }); return sock; } });
  const w = await p;
  assert.match(sent[0], /^GET \/api\/ws\?stream=1 HTTP\/1\.1/);
  let ran = false;
  await withWarm(async () => w, async () => { ran = true; });
  assert.ok(ran && sock.destroyed);
  assert.equal(hasPicture({ online: true, captured_fps: 0 }), false, 'online with no frames is no picture');
  assert.equal(hasPicture({ online: true, captured_fps: 30 }), true);
});

test('refuseReshape sits below every entry point, raw included: no EDID writes, no factory reset, no firmware', async () => {
  const { refuseReshape, httpsRequest, makeClient } = await import('../src/kvmd.mjs');
  for (const [m, u] of [['POST', '/api/upgrade/edid'], ['PUT', 'https://kvm.local/api/edid?x=1'], ['GET', '/api/upgrade/reset_default'], ['POST', '/api/system/factory_reset'], ['POST', '/api/upgrade/firmware']]) {
    assert.ok(refuseReshape(m, u), `${m} ${u}`);
  }
  assert.equal(refuseReshape('GET', '/api/upgrade/edid'), null);
  assert.equal(refuseReshape('POST', '/api/hid/print?limit=0'), null);
  await assert.rejects(httpsRequest({ url: 'https://192.0.2.1/api/upgrade/edid', method: 'POST' }), /refused/);
  let calls = 0;
  const c = makeClient({ base: 'https://kvm.fake', pin: 'x', password: 'p', request: async () => { calls++; return { status: 200, headers: {}, body: Buffer.from('{}') }; }, warm: false });
  await assert.rejects(c.raw('POST', '/api/upgrade/edid', { body: 'x' }), /refused/);
  await assert.rejects(c.raw('GET', '/api/upgrade/reset_default'), /refused/);
  assert.equal(calls, 0, 'the request never left');
});

test('the outbox waits long enough for a sitter that has no picture to say so (#1340)', () => {
  assert.ok(outboxWaitMs('screenshot') > 23500, 'the sitter answered a failed screenshot after 23.4 s on 2026-12-21');
  assert.equal(outboxWaitMs('type'), 60000);
  assert.equal(outboxWaitMs('click'), 15000);
});
