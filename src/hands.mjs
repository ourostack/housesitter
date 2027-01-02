// Eyes and hands on a Mac below the accessibility tree: the screen and the keyboard/mouse through its KVM, from
// before login (the FileVault screen) to a frozen app. Import it; agents and other tools build on it.
//
//   import { open } from '@ouro.bot/housesitter';
//   const mac = await open('studio');                          // picks a transport, says which (mac.via)
//   const shot = await mac.screenshot({ maxWidth: 1280 });     // { image, mime, width, height }: JPEG bytes
//   await mac.click(640, 400);                                 // in the last screenshot's pixels, whatever its size
//   await mac.type('hello');                                   // never a secret: see below
//   await mac.key('cmd+space');
//   await mac.computer({ action: 'left_click', coordinate: [640, 400] });  // Anthropic computer-use tool input
//
// Coordinates are always in the picture you last saw: a screenshot shrunk to 1280 px wide maps back to the Mac's
// real resolution, so an agent never does the scaling arithmetic itself. The command line starts a process per command, so
// it hands in `last` (lastPicture in shots.mjs): the size of the picture an earlier command took.
//
// Transports (pluggable: registerTransport(kind, factory)):
//   direct  kvmd's HTTPS API at a configured endpoint (LAN, or the tailnet): ~0.2-1 s an action. Pinned certificate.
//   outbox  through the sitter's GitHub gists, from anywhere with GitHub: ~2-4 s an action.
// type() refuses anything that looks like a password or token. The Mac's password is typed only by the sitter.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { absPoint, hasJpegScan, imageSize, keyNames, looksSecret } from './keys.mjs';
import { connect, hasPicture, httpsRequest, withWarm } from './kvmd.mjs';
import { macConfig, secretStore } from './config.mjs';
import * as O from './outbox.mjs';
import { recordAction } from './screen-clear.mjs';
import { frameSource } from './frames.mjs';

export class Refusal extends Error {
  constructor(code, message, extra = {}) { super(message); this.code = code; Object.assign(this, extra); }
}

const transports = new Map();
export function registerTransport(kind, factory) { transports.set(kind, factory); }

// ---------- direct: kvmd over HTTPS ----------

// Every snapshot asks kvmd the same plain thing. Asking for a preview size is a different request each time, and on
// the GL.iNet Comet kvmd's streamer restarted around changing snapshot requests; each start takes video-encoder memory,
// which ran out (2026-11-19). So the picture is shrunk here, on the Mac, never by kvmd.
export const SNAPSHOT_PATH = '/api/streamer/snapshot?allow_offline=1';

// A JPEG at most maxWidth wide, with macOS's own sips; the picture as it is elsewhere, or if that fails.
export function shrinkJpeg(image, maxWidth, { run = spawnSync, platform = process.platform } = {}) {
  let size;
  try { size = imageSize(image); } catch { return image; }
  if (!maxWidth || size.width <= maxWidth || platform !== 'darwin' || !(image[0] === 0xff && image[1] === 0xd8)) return image;
  let dir;
  try { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'housesitter-shot-')); } catch { return image; }
  try {
    const src = path.join(dir, 'in.jpg');
    const out = path.join(dir, 'out.jpg');
    fs.writeFileSync(src, image);
    const r = run('/usr/bin/sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '80', '--resampleWidth', String(Math.round(maxWidth)), src, '--out', out], { encoding: 'utf8', timeout: 20000 });
    const small = r.status === 0 && fs.existsSync(out) ? fs.readFileSync(out) : null;
    return small && small[0] === 0xff && small[1] === 0xd8 ? small : image;
  } catch {
    return image;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export function directTransport(client, { via = `direct ${client.base}`, shrink = shrinkJpeg } = {}) {
  const snapshot = async () => {
    const r = await client.raw('GET', SNAPSHOT_PATH, { timeoutMs: 15000 });
    if (r.status !== 200) throw new Refusal('action-failed', `snapshot -> HTTP ${r.status}${r.status === 503 ? ' (no video client: the encoder is idle; GLKVM starts it only while something watches)' : ''}`);
    // A GL-RM1PE (V1.7.1) at 2560x1440 answers 200 with raw H.264 instead of a JPEG (seen 2026-11-08).
    if (!(r.body?.[0] === 0xff && r.body?.[1] === 0xd8) && r.body?.[0] !== 0x89) throw new Refusal('action-failed', 'snapshot -> not a JPEG (raw H.264: this KVM needs a frame decoded on the device; the sitter does that)');
    // A snapshot can already be a preview. Ask about this frame's source while the streamer is still warm.
    const s = await client.streamer?.().catch(() => null);
    const source = s?.streamer?.source?.resolution || s?.source?.resolution;
    const width = Number(source?.width), height = Number(source?.height);
    const real = Number.isInteger(width) && width > 0 && Number.isInteger(height) && height > 0 ? { width, height } : imageSize(r.body);
    return { body: r.body, real, live: hasPicture(s?.streamer?.source || s?.source) };
  };
  return {
    via,
    async screenshot({ maxWidth } = {}) {
      const { body, real, live } = await withWarm(client.warm, snapshot);
      const image = shrink(body, maxWidth);
      return { image, ...imageSize(image), real, live };
    },
    async click({ x, y, w, h, button = 'left', count = 1 }) {
      const [tx, ty] = absPoint(x, y, w, h);
      await client.moveTo(tx, ty);
      for (let n = 0; n < count; n++) { await client.button(button, true); await client.button(button, false); }
    },
    async move({ x, y, w, h }) { const [tx, ty] = absPoint(x, y, w, h); await client.moveTo(tx, ty); },
    async button({ button = 'left', down, timeoutMs, until }) { await client.button(button, down, { timeoutMs, until }); },
    async mouse() { const h = await client.hid(); return { online: h?.online === false ? false : h?.mouse?.online ?? h?.online, busy: h?.busy }; },
    async type(text) { await client.type(text); },
    async key(names) { if (names.length === 1) await client.sendKey(names[0]); else await client.shortcut(names); },
    async scroll({ x, y, w, h, dx = 0, dy = 0 }) { if (x != null) { const [tx, ty] = absPoint(x, y, w, h); await client.moveTo(tx, ty); } await client.wheel(dx, dy); },
  };
}

// ---------- outbox: through the sitter's gists ----------

// How long to wait for the sitter's reply to one outbox request. Typing slow text takes long; a screenshot is quick when
// the KVM has a picture, but when it has none the sitter needs about 23 s to say so (2026-12-21), and a clear failure
// beats a timeout that asks whether the sitter is on.
export function outboxWaitMs(op) {
  return op === 'type' ? 60000 : op === 'observe_screen' ? 100000 : op === 'screenshot' ? 45000 : 15000;
}

// A sitter from before 0.6.140 has no observe_screen. Its screenshot reads the same picture, though it may nudge the pointer to
// wake a still one. Its `look` is never asked for: that ran a whole pass, which can unlock the Mac or cut its power.
// `passive`: never ask for that one.
export async function observeScreen(send, name, width, passive = false) {
  const args = { ...(width ? { width } : {}), expected_mac: name };
  const r = await send('observe_screen', args);
  return !passive && r?.code === 'action-unavailable' && /unknown op/.test(String(r.result)) ? { ...await send('screenshot', args), older: true } : r;
}

export function passivePicture(r, name) {
  if (!r || r.ok !== true) {
    throw new Refusal(r?.code || 'action-failed', `passive picture failed: ${typeof r?.result === 'string' ? r.result : 'the sitter did not return a valid reply'}`);
  }
  const file = r.files?.[`${name}.screen.jpg.b64`];
  if (file?.cutOff) throw new Refusal('action-failed', `the KVM sent the picture, but it did not arrive whole. ${file.cutOff}. The video is not the problem; try again`);
  const b64 = typeof file === 'string' ? file : file?.content;
  const source = frameSource(r.result?.frame);
  const frame = typeof r.result?.frame === 'string' ? r.result.frame.split('.') : [];
  if (!b64 || !source?.live || !source.at || !frame[2] || !frame[4]) throw new Refusal('action-failed', 'the sitter returned no live picture and frame id; check video and try again');
  const image = Buffer.from(b64, 'base64');
  if (!hasJpegScan(image)) throw new Refusal('action-failed', 'the sitter returned an invalid picture; check video and try again');
  const size = imageSize(image);
  if (!size.width || !size.height) throw new Refusal('action-failed', 'the sitter returned a picture without dimensions; check video and try again');
  return { image, ...size, real: r.result?.real, live: true, frame: r.result.frame, ...(r.older ? { older_sitter: true } : {}) };
}

export function outboxTransport(name, { send }) {
  const ask = async (op, args) => {
    const r = await send(op, args);
    if (!r.ok) throw new Refusal(r.code === 'action-unavailable' || r.code === 'input-invalid' ? r.code : 'action-failed', `${op} via the outbox: ${r.code || ''} ${typeof r.result === 'string' ? r.result : JSON.stringify(r.result)}`);
    return r;
  };
  return {
    via: 'outbox (GitHub)',
    async screenshot({ maxWidth = 1280 } = {}) {
      return passivePicture(await observeScreen(send, name, maxWidth), name);
    },
    // The sitter maps pixels itself: send the size these coordinates are in, so both sides agree.
    async click({ x, y, w, h, button = 'left', count = 1 }) { await ask('click', { x, y, w, h, button, double: count === 2, count }); },
    async move() { throw new Refusal('action-unavailable', 'mouse_move is direct-only (the outbox moves and clicks in one request)', { available: ['screenshot', 'left_click', 'right_click', 'double_click', 'type', 'key', 'scroll'] }); },
    async button() { throw new Refusal('action-unavailable', 'press-and-hold is direct-only', { available: ['screenshot', 'left_click', 'right_click', 'double_click', 'type', 'key', 'scroll'] }); },
    async type(text) { await ask('type', { text }); },
    async key(names) { await ask('key', { combo: names.join('+') }); },
    async scroll({ x, y, w, h, dx = 0, dy = 0 }) { await ask('scroll', { x, y, w, h, dx, dy }); },
  };
}

// ---------- the driver agents hold ----------

// With a mac name, every action that touches the screen goes in this Mac's action log (src/screen-clear.mjs), so another
// session can see who is acting on the screen before it reads or clicks. Typed text is logged by its length only.
export function driver(t, { mac = null, log = recordAction, last = null } = {}) {
  const note = (action, detail) => { if (mac && log) log(mac, action, { via: t.via, ...detail }); };
  let seen = null;   // the last screenshot's size: coordinates come in this space
  let real = null;   // the Mac's real output size: what the KVM maps to
  let cursor = null;
  const space = async () => {
    if (!seen && last) {
      // Never a guess at the size: the point was read in some picture, and a new one may not match it.
      const p = last.read();
      if (!p) throw new Refusal('input-invalid', `this session has taken no screenshot of ${mac || 'this Mac'} to click in: take one, then give a point in its pixels. If you just did, set HOUSESITTER_ACTOR to the same name for both commands`, { path: '$.coordinate' });
      seen = { width: p.width, height: p.height };
      real = p.real;
    }
    if (!seen) await api.screenshot();
    return seen;
  };
  const toReal = async (x, y) => {
    const s = await space();
    if (!(Number.isFinite(x) && Number.isFinite(y))) throw new Refusal('input-invalid', 'coordinates must be numbers', { path: '$.coordinate' });
    if (x < 0 || y < 0 || x >= s.width || y >= s.height) throw new Refusal('input-invalid', `point ${x},${y} is off the ${s.width}x${s.height} screenshot, the last one taken here. If you read it in a picture of another size, take a new screenshot and use its pixels`, { path: '$.coordinate' });
    const r = real || s;
    return { x: Math.round((x * r.width) / s.width), y: Math.round((y * r.height) / s.height), w: r.width, h: r.height };
  };
  const api = {
    get via() { return t.via; },
    // The size of the picture coordinates are in now, for whoever carries it to another process.
    get picture() { return seen && { ...seen, real: real || seen }; },
    async screenshot({ maxWidth } = {}) {
      const s = await t.screenshot({ maxWidth });
      seen = { width: s.width, height: s.height };
      real = s.real || seen;
      return { image: s.image, mime: s.image[0] === 0x89 ? 'image/png' : 'image/jpeg', width: s.width, height: s.height, real, via: t.via, frame: s.frame || null, ...(s.older_sitter ? { older_sitter: true } : {}) };
    },
    async click(x, y, { button = 'left', double = false, count = double ? 2 : 1 } = {}) {
      if (!['left', 'right', 'middle'].includes(button)) throw new Refusal('input-invalid', `button must be left, right or middle (got ${button})`, { path: '$.button' });
      const p = await toReal(x, y);
      await t.click({ ...p, button, count });
      note('click', { x, y, button, count });
      cursor = [x, y];
      return { ok: true, via: t.via, picture: { ...seen } };
    },
    async move(x, y) { const p = await toReal(x, y); await t.move(p); note('move', { x, y }); cursor = [x, y]; return { ok: true, via: t.via }; },
    async drag(from, to) {
      await api.move(from[0], from[1]);
      await t.button({ button: 'left', down: true });
      try { await api.move(to[0], to[1]); } finally { await t.button({ button: 'left', down: false }); }
      return { ok: true, via: t.via };
    },
    async type(text) {
      if (typeof text !== 'string' || !text || text.length > 2000) throw new Refusal('input-invalid', 'type takes 1-2000 characters', { path: '$.text' });
      if (looksSecret(text)) throw new Refusal('input-invalid', 'refusing to type something that looks like a password or token (the sitter types the Mac password itself, at the prompt)', { path: '$.text' });
      await t.type(text);
      note('type', { chars: text.length });
      return { ok: true, via: t.via };
    },
    async key(combo) {
      let names;
      try { names = keyNames(combo); } catch (e) { throw new Refusal('input-invalid', e.message, { path: '$.text' }); }
      await t.key(names);
      note('key', { combo: names.join('+') });
      return { ok: true, via: t.via };
    },
    async scroll(x, y, { direction = 'down', amount = 3 } = {}) {
      const step = Math.max(1, Math.min(20, Math.round(amount)));
      const d = { up: [0, step], down: [0, -step], left: [-step, 0], right: [step, 0] }[direction];
      if (!d) throw new Refusal('input-invalid', 'scroll_direction is up, down, left or right', { path: '$.scroll_direction' });
      const p = x == null ? {} : await toReal(x, y);
      await t.scroll({ ...p, dx: d[0], dy: d[1] });
      note('scroll', { direction, ...(x == null ? {} : { x, y }) });
      return { ok: true, via: t.via };
    },
    // Anthropic's computer-use tool input, as-is. Returns what a tool_result needs: an image for screenshot, else text.
    async computer(input = {}) {
      const a = input.action;
      const at = input.coordinate;
      switch (a) {
        case 'screenshot': {
          const s = await api.screenshot({ maxWidth: input.max_width || 1280 });
          return { type: 'image', source: { type: 'base64', media_type: s.mime, data: s.image.toString('base64') }, width: s.width, height: s.height };
        }
        case 'left_click': case 'right_click': case 'middle_click': case 'double_click': case 'triple_click': {
          if (!at) throw new Refusal('input-invalid', `${a} needs coordinate [x, y]`, { path: '$.coordinate' });
          const button = a === 'right_click' ? 'right' : a === 'middle_click' ? 'middle' : 'left';
          await api.click(at[0], at[1], { button, count: a === 'double_click' ? 2 : a === 'triple_click' ? 3 : 1 });
          return { type: 'text', text: `${a} at ${at[0]},${at[1]}` };
        }
        case 'mouse_move': await api.move(at[0], at[1]); return { type: 'text', text: `moved to ${at[0]},${at[1]}` };
        case 'left_click_drag': await api.drag(input.start_coordinate || cursor || at, at); return { type: 'text', text: `dragged to ${at[0]},${at[1]}` };
        case 'type': await api.type(input.text); return { type: 'text', text: `typed ${String(input.text).length} characters` };
        case 'key': await api.key(input.text); return { type: 'text', text: `pressed ${input.text}` };
        case 'scroll': await api.scroll(at?.[0], at?.[1], { direction: input.scroll_direction, amount: input.scroll_amount }); return { type: 'text', text: `scrolled ${input.scroll_direction}` };
        case 'wait': await new Promise((r) => setTimeout(r, Math.min(10, Math.max(0, Number(input.duration) || 1)) * 1000)); return { type: 'text', text: 'waited' };
        case 'cursor_position': return { type: 'text', text: cursor ? `X=${cursor[0]},Y=${cursor[1]}` : 'unknown (nothing has moved the pointer yet)' };
        default: throw new Refusal('action-unavailable', `unknown action ${a}`, { available: ['screenshot', 'left_click', 'right_click', 'middle_click', 'double_click', 'triple_click', 'mouse_move', 'left_click_drag', 'type', 'key', 'scroll', 'wait', 'cursor_position'] });
      }
    },
  };
  return api;
}

registerTransport('direct', async (mac, deps) => {
  const store = deps.secrets || secretStore();
  const password = deps.password || (() => store.get(mac.kvm.admin_password) || '');
  const { client, endpoint } = await connect({ endpoints: mac.kvm.endpoints, pin: mac.kvm.tls_sha256, user: mac.kvm.user, password, request: deps.request || httpsRequest, warm: deps.warm });
  const t = directTransport(client, { via: `direct ${endpoint.label || endpoint.url}${endpoint.fallback ? ' (fallback)' : ''}` });
  // GLKVM encodes video only while a viewer is connected, so a headless snapshot can 503, or 500 on a GL-RM1PE at 2560x1440
  // (device/sitter.py). The sitter on the KVM knows how to wake the encoder: ask it for the picture instead (deps.sitter is a
  // sitterClient).
  if (deps.sitter) {
    const direct = t.screenshot;
    t.screenshot = async (o = {}) => {
      try { return await direct(o); } catch (e) {
        if (!/HTTP 5\d\d|not a JPEG/.test(e.message)) throw e;
        return passivePicture(await observeScreen(deps.sitter.op, mac.name, o.maxWidth || 1920, o.passive), mac.name);
      }
    };
  }
  return t;
});

registerTransport('outbox', async (mac, deps) => {
  const o = mac.outbox;
  if (!o?.gist) throw new Error('no outbox configured');
  const store = deps.secrets || secretStore();
  const gh = deps.gh || O.gistClient({ token: () => (o.token && store.get(o.token)) || O.ghCliToken() });
  const send = deps.send || ((op, args) => O.send(mac.name, o, gh, op, args, { timeoutMs: outboxWaitMs(op) }));
  return outboxTransport(mac.name, { send });
});

// One transport itself, for whoever has to check something between moving the pointer and pressing.
export const transportOf = (kind, mac, deps = {}) => transports.get(kind)(mac, deps);

// Open a Mac by its config name. transport: 'auto' tries direct, then outbox.
export async function open(name, { transport = 'auto', deps = {} } = {}) {
  const mac = deps.mac || macConfig(name, deps.cfg);
  const order = transport === 'auto' ? ['direct', 'outbox'] : [transport];
  const errors = [];
  for (const kind of order) {
    const f = transports.get(kind);
    if (!f) { errors.push(`${kind}: no such transport`); continue; }
    try { return driver(await f(mac, deps), { mac: mac.name, ...(deps.log !== undefined ? { log: deps.log } : {}), ...(deps.last ? { last: deps.last } : {}) }); } catch (e) { errors.push(`${kind}: ${e.message}`); }
  }
  throw new Refusal('action-failed', `no route to ${name}'s KVM (${errors.join('; ')})`);
}
