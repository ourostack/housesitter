import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { once } from 'node:events';
import vm from 'node:vm';

class Element {
  constructor() { this.children = []; this.text = ''; this.dataset = {}; }
  set textContent(value) { this.text = value; this.children = []; }
  get textContent() { return this.text + this.children.map((c) => typeof c === 'string' ? c : c.textContent).join(''); }
  set innerHTML(value) { this.text = value; this.children = []; }
  get innerHTML() { return this.textContent; }
  get childNodes() { return this.children; }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.text = ''; this.children = children; }
  insertAdjacentHTML() {}
  addEventListener() {}
}

async function page(t, initial) {
  const replies = new Map(), held = [], timers = [], said = [];
  const server = http.createServer((req, res) => {
    const reply = replies.get(req.url.split('/')[1]);
    if (!reply) return req.socket.destroy();
    if (reply === 'frozen') return held.push(req.socket);
    res.writeHead(reply.status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(reply.body));
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const port = server.address().port;
  const nodes = new Map();
  const document = { hidden: true, getElementById: (id) => {
    if (!nodes.has(id)) nodes.set(id, new Element());
    return nodes.get(id);
  }, createElement: () => new Element() };
  const line = document.getElementById('summary');
  Object.defineProperty(line, 'textContent', { get() { return this.text; }, set(v) { this.text = v; said.push(v); } });
  let now = 100000;
  class Clock extends Date { static now() { return now; } }
  const origin = 'http://kvm.example';
  const file = fs.readFileSync(new URL('../device/page/page.js', import.meta.url), 'utf8');
  let hideOrShow;
  document.addEventListener = (name, f) => { hideOrShow = f; };
  const source = file
    .replace("import { hands, watch } from './live.js';", '')
    .split('async function start(m)')[0];
  const context = vm.createContext({
    document, location: { origin, href: `${origin}/` }, URL, AbortSignal, Date: Clock,
    Image: Element, localStorage: { getItem: () => JSON.stringify(initial), setItem() {} },
    setTimeout: (f, ms) => { timers.push({ f, ms }); return timers.at(-1); }, clearTimeout: (x) => { if (x) x.ms = 0; },
    fetch: (url, options) => {
      const target = new URL(url, origin);
      return fetch(`http://127.0.0.1:${port}/${target.host}${target.pathname}`, options);
    },
  });
  vm.runInContext(`${source}\n${file.match(/^document\.addEventListener\('visibilitychange'.*$/m)[0]}\nlet view = null; globalThis.page = { refresh, open(id) { view = { name: 'mac', id }; mac(); } };`, context);
  /** One round in which a KVM takes longer than the 1.5 seconds after which the page draws what it has, then gives no answer. */
  const slow = async (frozen, answer = (socket) => socket.destroy(), meanwhile = () => {}) => {
    const round = context.page.refresh(), draws = timers.splice(0).find((x) => x.ms === 1500);
    while (held.length < frozen) await new Promise((next) => setTimeout(next, 5));
    draws.f();
    meanwhile();
    now += 5000;
    held.splice(0).forEach(answer);
    await round;
    now += 5000;
  };
  return {
    slow, said, replies, hideOrShow: () => hideOrShow(), refresh: () => context.page.refresh(), open: (id) => context.page.open(id),
    text: (id) => document.getElementById(id).textContent, advance: (ms) => { now += ms; },
  };
}

const identity = { status: 503, body: { error: "Can't check your identity with Tailscale. Try again in a moment." } };
const remembered = { name: 'Studio', word: 'Up', tone: 'good', page: 'http://kvm.example/', note: 'Its power was off.', watts: 10, action: ['power_cycle', 'Restart'] };

test('a persistent identity failure is not silence, and clears on silence and recovery', async (t) => {
  const p = await page(t, [remembered]);
  p.replies.set('kvm.example', identity);
  await p.refresh();
  assert.equal(p.text('summary'), 'Connecting…');
  p.advance(15001);
  await p.refresh();
  p.open(remembered.page);
  assert.match(p.text('summary'), /KVM answers.*can't check who you are/);
  assert.match(p.text('about'), /KVM answers.*can't check who you are/);
  assert.doesNotMatch(p.text('about'), /power|network|can't reach/i);
  assert.doesNotMatch(p.text('about'), /Restart|Take over/);
  p.replies.delete('kvm.example');
  p.advance(5000);
  await p.refresh();
  assert.doesNotMatch(p.text('about'), /power and network/, 'one try it misses says nothing yet');
  p.advance(15001);
  await p.refresh();
  assert.match(p.text('summary'), /Can't reach any KVM/);
  assert.match(p.text('about'), /power and network/);
  p.replies.set('kvm.example', { status: 200, body: { macs: [{ ...remembered, here: true }] } });
  await p.refresh();
  assert.equal(p.text('summary'), 'All well.');
  assert.doesNotMatch(p.text('about'), /can't check who you are|can't reach/i);
});

test('an identity failure is visible alongside a healthy KVM, but another 503 is not identity trouble', async (t) => {
  const peer = { name: 'Garage', word: 'Up', tone: 'good', page: 'http://other.example/' };
  const p = await page(t, [remembered, peer]);
  p.replies.set('kvm.example', identity);
  p.replies.set('other.example', { status: 200, body: { macs: [remembered, { ...peer, here: true }] } });
  await p.refresh();
  p.advance(15001);
  await p.refresh();
  p.open(remembered.page);
  assert.equal(p.text('summary'), "Studio's KVM can't check who you are.");
  assert.match(p.text('about'), /KVM answers.*can't check/);
  p.replies.set('kvm.example', { status: 503, body: { error: 'Another failure' } });
  await p.refresh();
  assert.doesNotMatch(p.text('summary'), /can't check who you are/);
  assert.match(p.text('about'), /power and network/);
});

test('one KVM that cannot check you hides no other trouble, nor what is known of its own Mac', async (t) => {
  const garage = { name: 'Garage', word: 'Frozen', tone: 'bad', page: 'http://other.example/' };
  const p = await page(t, [garage, remembered]);
  p.replies.set('kvm.example', { status: 200, body: { macs: [{ ...remembered, here: true, word: 'Off', tone: 'bad' }, garage] } });
  p.replies.set('other.example', identity);
  await p.refresh();
  p.advance(15001);
  await p.refresh();
  assert.equal(p.text('summary'), "Studio: off. 1 other needs a look. Garage's KVM can't check who you are.");
  p.open(garage.page);
  assert.match(p.text('about'), /Frozen.*can't check who you are.*last that was heard/);
});

test('a KVM that is no longer on the list is not spoken of', async (t) => {
  const p = await page(t, [remembered, { name: 'Garage', word: 'Up', tone: 'good', page: 'http://other.example/' }]);
  p.replies.set('kvm.example', { status: 200, body: { macs: [{ ...remembered, here: true }] } });
  p.replies.set('other.example', identity);
  await p.refresh();
  p.advance(15001);
  await p.refresh();
  await p.refresh();
  assert.equal(p.text('summary'), 'All well.');
});

test('with no usable answer at all, one that cannot check you does not speak for one that is dead', async (t) => {
  const garage = { name: 'Garage', word: 'Up', tone: 'good', page: 'http://other.example/' };
  for (const [host, name] of [['kvm.example', 'Studio'], ['other.example', 'Garage']]) {
    const p = await page(t, [remembered, garage]);
    p.replies.set(host, identity);
    await p.refresh();
    p.advance(15001);
    await p.refresh();
    assert.equal(p.text('summary'), `${name}'s KVM can't check who you are. Can't reach the rest: check that they have power and network.`);
    p.replies.set('kvm.example', identity);
    p.replies.set('other.example', identity);
    await p.refresh();
    assert.match(p.text('summary'), /^Your KVMs answer, but can't check who you are/);
  }
});

for (const [what, macs, replies, line] of [
  ['one frozen KVM', [remembered], { 'kvm.example': 'frozen' }, "Can't reach any KVM. Check that Tailscale is on; this is what they last said."],
  ['two frozen KVMs', [remembered, { ...remembered, name: 'Garage', page: 'http://other.example/' }], { 'kvm.example': 'frozen', 'other.example': 'frozen' }, "Can't reach any KVM. Check that Tailscale is on; this is what they last said."],
  ['one frozen and one that cannot check you', [remembered, { ...remembered, name: 'Garage', page: 'http://other.example/' }], { 'kvm.example': 'frozen', 'other.example': identity }, "Garage's KVM can't check who you are. Can't reach the rest: check that they have power and network."],
  ['one frozen KVM whose Mac needed a look', [{ ...remembered, word: 'Off', tone: 'bad' }], { 'kvm.example': 'frozen' }, "Can't reach any KVM. Check that Tailscale is on; this is what they last said."],
]) {
  test(`${what}: the line stays the same from one try to the next, and an answer clears it`, async (t) => {
    const p = await page(t, macs);
    const frozen = Object.values(replies).filter((x) => x === 'frozen').length;
    for (const [host, reply] of Object.entries(replies)) p.replies.set(host, reply);
    for (let i = 0; i < 6; i += 1) await p.slow(frozen);
    assert.deepEqual(p.said, ['Connecting…', line]);
    p.replies.set('kvm.example', { status: 200, body: { macs: macs.map((m, i) => ({ ...m, word: 'Up', tone: 'good', here: !i })) } });
    p.replies.set('other.example', { status: 200, body: { macs: macs.map((m, i) => ({ ...m, word: 'Up', tone: 'good', here: !!i })) } });
    await p.refresh();
    assert.deepEqual(p.said.slice(2), ['All well.']);
  });
}

test('a while in a conversation takes back nothing the page knew, however slowly a KVM then says it cannot check you', async (t) => {
  const garage = { ...remembered, name: 'Garage', page: 'http://other.example/' };
  const body = JSON.stringify(identity.body);
  const cannot = (socket) => socket.end(`HTTP/1.1 503 x\r\ncontent-type: application/json\r\ncontent-length: ${body.length}\r\nconnection: close\r\n\r\n${body}`);
  for (const macs of [[garage], [remembered, garage]]) {
    const p = await page(t, macs);
    const studio = macs.length > 1;
    p.replies.set('kvm.example', studio ? { status: 200, body: { macs: [{ ...remembered, here: true }, garage] } } : identity);
    p.replies.set('other.example', identity);
    for (let i = 0; i < 3; i += 1) { await p.refresh(); p.advance(10000); }
    const known = p.said.at(-1);
    assert.match(known, studio ? /^Garage's KVM can't check who you are/ : /^Your KVMs answer, but can't check/);
    p.open(garage.page);
    const about = p.text('about'), tries = p.said.length;
    assert.match(about, /can't check who you are/);
    p.advance(60000);
    if (!studio) p.replies.set('kvm.example', 'frozen');
    p.replies.set('other.example', 'frozen');
    for (let i = 0; i < 3; i += 1) {
      await p.slow(studio ? 1 : 2, cannot, () => { p.open(garage.page); assert.equal(p.text('about'), about); });
      p.open(garage.page);
      assert.equal(p.text('about'), about);
    }
    assert.deepEqual(p.said.slice(tries), []);
    assert.equal(p.text('summary'), known);
  }
});

test('a KVM that dies while the phone is locked is not said to answer', async (t) => {
  const p = await page(t, [remembered]);
  p.replies.set('kvm.example', identity);
  for (let i = 0; i < 3; i += 1) { await p.refresh(); p.advance(10000); }
  const tries = p.said.length;
  p.hideOrShow();
  p.advance(3600000);
  p.hideOrShow();
  p.replies.set('kvm.example', 'frozen');
  for (let i = 0; i < 4; i += 1) await p.slow(1);
  assert.deepEqual(p.said.slice(tries), ['Connecting…', "Can't reach any KVM. Check that Tailscale is on; this is what they last said."]);
});
