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
  const replies = new Map();
  const server = http.createServer((req, res) => {
    const reply = replies.get(req.url.split('/')[1]);
    if (!reply) return req.socket.destroy();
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
  let now = 100000;
  class Clock extends Date { static now() { return now; } }
  const origin = 'http://kvm.example';
  const source = fs.readFileSync(new URL('../device/page/page.js', import.meta.url), 'utf8')
    .replace("import { hands, watch } from './live.js';", '')
    .split('async function start(m)')[0];
  const context = vm.createContext({
    document, location: { origin, href: `${origin}/` }, URL, AbortSignal, Date: Clock,
    Image: Element, localStorage: { getItem: () => JSON.stringify(initial), setItem() {} },
    setTimeout: () => 0, clearTimeout() {},
    fetch: (url, options) => {
      const target = new URL(url, origin);
      return fetch(`http://127.0.0.1:${port}/${target.host}${target.pathname}`, options);
    },
  });
  vm.runInContext(`${source}\nlet view = null; globalThis.page = { refresh, open(id) { view = { name: 'mac', id }; mac(); } };`, context);
  return {
    replies, refresh: () => context.page.refresh(), open: (id) => context.page.open(id),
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
