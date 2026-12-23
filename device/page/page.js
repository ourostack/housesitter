// The app: the Macs, one Mac's live screen, and the conversation with the Housesitter on its KVM. It asks every KVM it
// knows of directly, so it works while any of them is down, the one it came from included.
import { hands, watch } from './live.js';

const $ = (id) => document.getElementById(id);
const el = (tag, text, cls) => Object.assign(document.createElement(tag), { textContent: text, className: cls || '' });

function ago(at) {
  const s = Math.max(0, Math.round((Date.now() - at) / 1000));
  if (!at) return 'never seen';
  if (s < 90) return 'seen just now';
  if (s < 5400) return `seen ${Math.round(s / 60)} minutes ago`;
  const h = Math.round(s / 3600);
  return h < 36 ? `seen ${h === 1 ? 'an hour' : `${h} hours`} ago` : `seen ${Math.round(h / 24)} days ago`;
}

/** A time today, else the day too. */
function when(at) {
  const d = new Date(at);
  const today = d.toDateString() === new Date().toDateString();
  return d.toLocaleString([], { ...(today ? {} : { weekday: 'short', month: 'short', day: 'numeric' }), hour: 'numeric', minute: '2-digit' });
}

/** Sets a line only when it changes, so a screen reader doesn't say it again. */
const say = (id, text) => { if ($(id).textContent !== text) $(id).textContent = text; };
const cap = (s) => s && s[0].toUpperCase() + s.slice(1);

function button(word, cls, press) {
  const b = el('button', word, `ouro-button ${cls}`);
  b.type = 'button';
  b.addEventListener('click', press);
  return b;
}

/** Asks one KVM, by its address ('' is the one this page came from). Plain text, so another KVM needs no second question first. */
async function ask(kvm, path, body) {
  const r = await fetch(kvm + path, { signal: AbortSignal.timeout(12000), ...(body && { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify(body) }) });
  const a = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(a.error || `HTTP ${r.status}`), { said: a.error, refused: r.status < 500 });
  return a;
}

// The Macs. Each KVM speaks for its own Mac; the rest of the list is what one of them has heard, this page's own first.
const kvmOf = (m) => { const at = m.page?.replace(/\/$/, ''); return at === location.origin ? '' : at; };
const answers = new Map();
let known = JSON.parse(localStorage.getItem('macs') || '[]');
let peeks = {};
const failed = {}; // what kept the last thing you started from reaching a KVM, until the next try

function gather() {
  const [from, list] = [...answers].find(([, macs]) => macs) || [];
  if (!list) return known;
  return list.map((m) => {
    const kvm = m.here ? from : kvmOf(m);
    const own = answers.get(kvm)?.find((o) => o.here);
    return kvm == null ? m : { ...m, ...own, kvm, page: new URL(kvm || '/', location.href).href, reach: !!own };
  });
}

let asking = null;
function refresh() {
  asking ??= round().finally(() => { asking = null; });
  return asking;
}

async function round() {
  const asked = new Set();
  // Draws once, when every KVM has answered, so no button moves under a thumb. A KVM that is slow or down holds up the rest for a moment only.
  let late = false;
  const wait = setTimeout(() => { late = true; draw(); }, 1500);
  for (;;) {
    const next = [...new Set(['', ...known.filter((m) => m.page).map(kvmOf)])].filter((k) => !asked.has(k));
    if (!next.length) break;
    await Promise.all(next.map(async (kvm) => {
      asked.add(kvm);
      if (!answers.has(kvm)) answers.set(kvm, null); // keeps this page's own first
      answers.set(kvm, await ask(kvm, '/api/macs').then((a) => a.macs, () => null));
      known = gather();
      if (late) draw();
    }));
  }
  clearTimeout(wait);
  draw();
  if ([...answers.values()].some(Boolean)) localStorage.setItem('macs', JSON.stringify(known.map(({ page, name, kind, agent, word, tone, note, at, since }) => ({ page, name, kind, agent, word, tone, note, at, since }))));
  else say('summary', "Can't reach any KVM. Check that Tailscale is on; this is what they last said.");
}

const DOING = { unlock: 'Unlocking it…', power_cycle: "Making sure it's really frozen. This takes about two minutes, then it restarts.", power_on: 'Turning it on…' };

function draw() {
  const need = known.filter((m) => ['bad', 'warn'].includes(m.tone));
  const same = need.filter((m) => m.word === need[0].word);
  const rest = need.length - same.length;
  const names = same.length > 2 ? `${same[0].name} and ${same.length - 1} others` : same.map((m) => m.name).join(' and ');
  say('summary', !known.length ? 'Looking for your Macs…' : !need.length ? 'All well.' : `${names}: ${need[0].word.toLowerCase()}.${rest ? ` ${rest} other${rest === 1 ? ' needs' : 's need'} a look.` : ''}`);
  const next = el('div', '');
  next.append(...known.map((m, i) => {
    const box = el('section', '');
    box.setAttribute('aria-labelledby', `mac-${i}`);
    const facts = [cap(m.kind), m.agent, m.watts != null && `${Math.round(m.watts)} W`, ago(m.at)].filter(Boolean).join(' · ');
    const p = el('p', '');
    p.append(el('strong', `${m.word}${m.since ? ` since ${when(m.since)}` : ''}${m.note ? '.' : ''}`, m.tone), m.note ? ` ${m.note}` : '', el('br', ''), el('span', facts, 'quiet'));
    box.append(Object.assign(el('h2', m.name), { id: `mac-${i}` }), p);
    if (m.page && m.reach === false) p.append(el('br', ''), "Your phone can't reach its KVM, so this is what another one heard. If it stays this way, check the KVM's power and network.");
    if (!m.page && !m.note?.includes('KVM')) p.append(el('br', ''), el('span', "It has no KVM, so you can't take it over from here.", 'quiet'));
    if (!('action' in m)) return box;
    const row = el('p', '', 'ouro-button-row');
    const news = m.doing ? DOING[m.doing] : failed[m.kvm] || m.did && Date.now() - m.did.at < 600000 && m.did.text;
    if (news) p.append(el('br', ''), news);
    if (peeks[m.kvm] && !m.doing) {
      const pic = el('p', '');
      const img = Object.assign(el('img', ''), { src: peeks[m.kvm].src, alt: `The screen of ${m.name}` });
      Object.assign(img.dataset, { ouroAllow: 'dark-art', ouroAllowWhy: "It is that Mac's own screen, whatever theme the phone is in." });
      pic.append(img, el('br', ''), el('span', `Its screen at ${when(peeks[m.kvm].at)}`, 'quiet'));
      box.append(pic);
    }
    if (m.action && !m.doing) row.append(button(m.action[1], '', () => start(m)));
    row.append(button('Take over', m.action && !m.doing ? 'ouro-button-secondary' : '', () => go('screen', m)));
    if (m.housesitter) row.append(button('Message Housesitter', 'ouro-button-secondary', () => go('talk', m)));
    else p.append(el('br', ''), el('span', "Housesitter isn't on its KVM yet, so you can't message it from here.", 'quiet'));
    box.append(row);
    return box;
  }));
  if (next.innerHTML !== $('macs').innerHTML) $('macs').replaceChildren(...next.childNodes); // never swaps a button under a finger for the same one
}

async function start(m) {
  const [op] = m.action;
  if (op === 'power_cycle' && !confirm(`Restart ${m.name}? Anything unsaved on it is lost.`)) return;
  delete failed[m.kvm];
  try { await ask(m.kvm, '/api/do', { op }); } catch (e) { failed[m.kvm] = e.said || `${m.name}'s KVM didn't answer. Look again in a moment, before you try once more.`; }
  await refresh();
  draw();
}

/** A personal Mac's screen is on the list from the start, for its owner. A work Mac's opens only on tap. */
function peek() {
  for (const m of known.filter((k) => 'action' in k && k.kind === 'personal')) {
    const canvas = document.createElement('canvas');
    const live = watch(wss(m.kvm), canvas, (s) => {
      if (s === 'waiting') return;
      live.close();
      peeks = { ...peeks, [m.kvm]: s === 'live' && { src: canvas.toDataURL('image/jpeg', 0.6), at: Date.now() } };
      draw();
    });
  }
}
const wss = (kvm) => new URL(kvm || '/', location.href).origin.replace(/^http/, 'ws');

// One view at a time. The phone's own Back comes back to the list.
let view = null; // { name, mac, close }
const VIEWS = { talk, screen };

function show(name, mac) {
  view?.close();
  view = null;
  for (const id of ['list', 'talk', 'screen']) $(id).hidden = id !== (name || 'list');
  scrollTo(0, 0);
  if (name) view = { name, mac, close: VIEWS[name](mac) };
}
function go(name, mac) { history.pushState(null, ''); show(name, mac); }
addEventListener('popstate', () => { show(); refresh().then(peek); });
for (const b of document.querySelectorAll('[data-back]')) b.addEventListener('click', () => history.back());

// Notifications: iOS allows them only in the app on the Home Screen, and only from a tap. They come from the KVM this app came from.
let canPush = 'PushManager' in self && Notification.permission === 'default';
async function notify() {
  const answer = await Notification.requestPermission();
  canPush = answer === 'default';
  if (answer !== 'granted') throw new Error(answer);
  const { key } = await ask('', '/api/talk?key');
  const sub = await (await navigator.serviceWorker.ready).pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  await ask('', '/api/talk', { phone: sub.endpoint });
}

// The conversation. It is the agent's own record, read again while the view is open.
// For each KVM, what you hadn't sent yet, and the last message until its KVM has it. Saved, because iOS closes the app when it likes.
const kept = JSON.parse(localStorage.getItem('words') || '{}');
const keep = (kvm, what) => { Object.assign(kept[kvm] ||= {}, what); localStorage.setItem('words', JSON.stringify(kept)); };

function talk(m) {
  $('who').replaceChildren(el('span', 'Housesitter'), ' ', el('span', `on ${m.name}'s KVM`));
  $('words').setAttribute('aria-label', `Message Housesitter on ${m.name}'s KVM`);
  $('said').replaceChildren(el('p', 'Getting your conversation…', 'ouro-message-note'));
  $('words').value = kept[m.kvm]?.draft || '';
  $('words').oninput = () => keep(m.kvm, { draft: $('words').value });
  // The end stays in view as answers come, the composer grows or the phone's keyboard opens, unless you scrolled up.
  const box = $('said').parentElement;
  let atEnd = true;
  box.onscroll = () => { atEnd = box.scrollHeight - box.scrollTop - box.clientHeight < 80; };
  const grows = new ResizeObserver(() => { if (atEnd) box.scrollTop = box.scrollHeight; });
  for (const part of [box, $('said'), $('write')]) grows.observe(part);
  let over = false;
  let timer;
  let sending = kept[m.kvm]?.sending; // the last message and its id, shown at once, until the agent's record has it
  let unsure = !!sending; // whether the KVM got it: the line dropped, or the app closed, before it said
  let asking = false; // the message is on its way to the KVM
  let trouble = '';
  let had = { said: [], working: false, asks: [] };

  const paint = () => {
    const rows = [];
    let last = 0;
    for (const s of [...had.said, ...(sending ? [{ from: 'me', text: sending.text }] : [])]) {
      const at = s.at && Date.parse(s.at);
      if (at && at - last > 3600000) rows.push(el('p', when(at), 'ouro-message-note'));
      last = at || last;
      const row = el('p', '', s.from === 'app' ? 'ouro-message-note' : 'ouro-message');
      if (s.from === 'me') row.dataset.from = 'me';
      if (s.from !== 'app') row.append(el('span', s.from === 'me' ? 'You: ' : 'Housesitter: ', 'ouro-sr-only'));
      row.append(s.text);
      rows.push(row);
    }
    if (!rows.length) rows.push(el('p', `Housesitter looks after your Macs. Ask how ${m.name} is doing, or for help with it.`, 'ouro-message-note'));
    for (const a of had.asks) {
      const row = el('p', `${a.text}?`, 'ouro-message-note');
      const reply = el('p', '', 'ouro-button-row');
      for (const [word, allow] of [['Allow once', true], ["Don't", false]]) reply.append(button(word, allow ? '' : 'ouro-button-secondary', () => send({ ask: a.id, allow })));
      rows.push(row, reply);
    }
    if (had.working && !had.asks.length) rows.push(el('p', 'Housesitter is working on it…', 'ouro-message-note'));
    if (canPush && !m.kvm && had.said.length) {
      const offer = el('p', '', 'ouro-button-row');
      offer.append(button('Notify me when it answers', 'ouro-button-secondary', () => notify().catch(() => { trouble = "This phone didn't turn notifications on. You can in Settings, under Notifications."; }).then(paint)));
      rows.push(offer);
    }
    if (trouble || unsure) rows.push(el('p', unsure ? `Checking with ${m.name}'s KVM whether this was sent. If this stays, check that Tailscale is on.` : trouble, 'ouro-message-note'));
    $('write').querySelector('button').disabled = had.working || !!sending;
    const next = el('div', '');
    next.append(...rows);
    if (next.innerHTML === $('said').innerHTML) return;
    atEnd ||= !!sending;
    $('said').replaceChildren(...rows);
  };
  const read = async () => {
    clearTimeout(timer);
    try {
      const got = await ask(m.kvm, '/api/talk');
      if (over) return;
      had = got;
      trouble = '';
      if (sending && got.said.some((s) => s.id === sending.id)) settled();
      else if (sending && !asking) {
        const it = sending;
        const { sent } = await ask(m.kvm, '/api/talk', { cancel: it.id }); // if it never got there, now it never will
        if (over) return;
        if (sending === it && !sent) notSent('Send it again when you like.');
        else if (sending === it) unsure = false;
      }
    } catch (e) {
      if (over) return;
      trouble = e.said || `Can't reach ${m.name}'s KVM. Check that Tailscale is on.`;
    }
    paint();
    clearTimeout(timer);
    timer = setTimeout(read, had.working || sending ? 1500 : 8000);
  };
  const settled = () => { sending = null; unsure = false; keep(m.kvm, { sending }); };
  const notSent = (why) => {
    // Its words go back in the box, ahead of any you have written since.
    keep(m.kvm, { draft: [sending.text, kept[m.kvm].draft].filter(Boolean).join('\n\n') });
    settled();
    $('words').value = kept[m.kvm].draft;
    trouble = `Not sent. ${why}`;
  };
  async function send(body) {
    if (body.text) asking = true;
    try {
      await ask(m.kvm, '/api/talk', body);
    } catch (e) {
      if (over) return;
      if (!body.text) trouble = `Not sent. ${e.said || `Can't reach ${m.name}'s KVM.`}`;
      else if (e.refused) notSent(e.said);
      else unsure = true;
      paint();
      if (!unsure) return;
    } finally {
      if (body.text) asking = false;
    }
    if (!over) read();
  }
  $('write').onsubmit = (e) => {
    e.preventDefault();
    const text = $('words').value.trim();
    if (had.working || sending || !text) return;
    const next = { text, id: crypto.randomUUID() };
    keep(m.kvm, { draft: '', sending: next }); // saved before the first try
    sending = next;
    $('words').value = '';
    trouble = '';
    paint();
    send(sending);
  };
  read();
  return () => { over = true; clearTimeout(timer); grows.disconnect(); $('words').value = ''; };
}

// The live screen. The pad under it is a trackpad, so one thumb does it all; tapping the picture clicks right there.
const STATES = {
  waiting: 'Getting its screen…',
  live: '',
  dark: 'No picture. The Mac may be off, or its display asleep. Return wakes it.',
  lost: 'Lost touch with its KVM. Trying again…',
  unable: "This browser can't show live video. An iPhone needs iOS 16.4 or later.",
};

function screen(m) {
  say('whose', m.name);
  $('pad').textContent = 'Slide to move, tap to click, hold to right-click. Two fingers scroll. Tap, then slide, to drag.';
  $('zoom').setAttribute('aria-pressed', 'false');
  const picture = $('picture');
  const stage = $('stage');
  picture.setAttribute('aria-label', `The screen of ${m.name}, live`);
  picture.getContext('2d').clearRect(0, 0, picture.width, picture.height);
  const kvm = wss(m.kvm);
  const mouse = hands(kvm);
  let live;
  const look = () => { live?.close(); live = document.hidden ? null : watch(kvm, picture, (s) => { say('state', STATES[s]); aim(); }); };
  const stop = new AbortController();
  const on = (what, type, f) => what.addEventListener(type, f, { signal: stop.signal, passive: false });

  /** Zoomed in, the picture follows the pointer. */
  function aim() {
    const scale = $('zoom').getAttribute('aria-pressed') === 'true' ? 2.5 : 1;
    const shift = (v) => (0.5 - Math.min(1 - 0.5 / scale, Math.max(0.5 / scale, v))) * 100 * scale;
    picture.style.transform = `translate(${shift(mouse.at.x)}%, ${shift(mouse.at.y)}%) scale(${scale})`;
  }
  let placed = false; // the KVM can't say where the pointer is, so the first touch only puts it in the middle
  const move = (x, y) => { placed = true; mouse.move(x, y); aim(); };
  const held = () => [...document.querySelectorAll('[data-hold][aria-pressed="true"]')];
  const letGo = () => { for (const b of held()) b.setAttribute('aria-pressed', 'false'); };
  const press = (code) => { mouse.press(code, held().map((b) => b.dataset.hold)); letGo(); };
  const click = (button) => { mouse.click(button, held().map((b) => b.dataset.hold)); letGo(); };
  const type = (text) => {
    const missing = mouse.type(text, held().map((b) => b.dataset.hold));
    letGo();
    if (missing) say('state', `The KVM can't type ${missing}`);
  };

  on(picture, 'click', (e) => { const r = picture.getBoundingClientRect(); placed = true; mouse.move((e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height); click(); }); // no aim(): a second tap has to land on the same spot

  // The pad: slide, tap, hold, two fingers, and tap then slide to drag.
  const fingers = new Map();
  let moved = 0;
  let many = 0;
  let hold = 0;
  let tapped = 0;
  let dragging = false;
  let wheel = 0;
  on($('pad'), 'pointerdown', (e) => {
    $('pad').setPointerCapture(e.pointerId);
    const first = !placed;
    if (first) move(0.5, 0.5);
    $('pad').textContent = first ? 'The pointer is in the middle now. Slide to move it, tap to click.' : '';
    if (!fingers.size) {
      moved = 0;
      many = first ? 0 : 1;
      dragging = !first && Date.now() - tapped < 300;
      if (dragging) mouse.button('left', true);
      else if (!first) hold = setTimeout(() => { hold = 0; many = 0; click('right'); }, 600);
    } else { many = 2; wheel = 0; clearTimeout(hold); }
    fingers.set(e.pointerId, [e.clientX, e.clientY]);
  });
  on($('pad'), 'pointermove', (e) => {
    const was = fingers.get(e.pointerId);
    if (!was) return;
    const [dx, dy] = [e.clientX - was[0], e.clientY - was[1]];
    fingers.set(e.pointerId, [e.clientX, e.clientY]);
    moved += Math.hypot(dx, dy);
    if (moved < 6) return;
    clearTimeout(hold);
    if (fingers.size > 1) {
      wheel += dy / fingers.size;
      const lines = Math.trunc(wheel / 12);
      if (lines) { mouse.scroll(0, lines); wheel -= lines * 12; }
    } else if (many < 2) {
      const speed = 1.4 + Math.min(2, Math.hypot(dx, dy) / 12);
      const { width, height } = picture.getBoundingClientRect();
      move(mouse.at.x + (dx * speed) / width, mouse.at.y + (dy * speed) / height);
    }
  });
  const up = (e) => {
    if (!fingers.delete(e.pointerId) || fingers.size) return;
    clearTimeout(hold);
    if (dragging) mouse.button('left', false);
    else if (many === 1 && moved < 6 && e.type === 'pointerup') { click(); tapped = Date.now(); }
    dragging = false;
  };
  on($('pad'), 'pointerup', up);
  on($('pad'), 'pointercancel', up);

  // The phone's keyboard types into a field nobody sees, which always holds one character so that Delete says something.
  const typed = $('typed');
  const full = () => { typed.value = ' '; typed.setSelectionRange(1, 1); };
  full();
  on(typed, 'beforeinput', (e) => {
    if (e.isComposing) return;
    e.preventDefault();
    if (e.inputType.startsWith('delete')) press('Backspace');
    else if (/^insert(LineBreak|Paragraph)$/.test(e.inputType)) press('Enter');
    else type(e.data ?? e.dataTransfer?.getData('text/plain') ?? '');
  });
  on(typed, 'compositionend', (e) => { type(e.data); full(); });
  on(typed, 'keydown', (e) => { if (/^(Arrow\w+|Tab|Escape)$/.test(e.key)) { e.preventDefault(); press(e.code); } });
  on(typed, 'focus', () => $('keyboard').setAttribute('aria-pressed', 'true'));
  on(typed, 'blur', () => $('keyboard').setAttribute('aria-pressed', 'false'));
  // A tap on a key or the picture must not close the phone's keyboard.
  for (const type of ['pointerdown', 'mousedown']) for (const part of [$('keys'), picture]) on(part, type, (e) => { if (document.activeElement === typed) e.preventDefault(); });
  on($('keys'), 'click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    const flip = () => b.setAttribute('aria-pressed', String(b.getAttribute('aria-pressed') !== 'true'));
    if (b.dataset.key) press(b.dataset.key);
    else if (b.dataset.hold) flip();
    else if (b.id === 'zoom') { flip(); aim(); } else if (document.activeElement === typed) typed.blur();
    else typed.focus();
  });
  on(document, 'visibilitychange', look);
  look();
  return () => { stop.abort(); live?.close(); mouse.close(); typed.blur(); letGo(); };
}

// The phone's keyboard covers the bottom of the page rather than making it shorter, so the page says how tall is left.
const fit = () => document.documentElement.style.setProperty('--ouro-seen-height', `${visualViewport.height}px`);
visualViewport.addEventListener('resize', () => { fit(); if (view) scrollTo(0, 0); });
fit();

$('install').hidden = !!navigator.standalone || !/iPhone|iPad/.test(navigator.userAgent);
navigator.serviceWorker?.register('/sw.js').catch(() => {}); // it still works, only not while this KVM is down
draw();
// A notification opens the conversation.
const answered = () => { const m = known.find((k) => k.housesitter && !k.kvm); if (m && view?.name !== 'talk') go('talk', m); };
navigator.serviceWorker?.addEventListener('message', answered);
refresh().then(() => { if (location.hash === '#talk') { history.replaceState(null, '', '/'); answered(); } }).then(peek);
if ('PushManager' in self && Notification.permission === 'granted') notify().catch(() => {}); // the phone's address for us can change
setInterval(() => { if (!document.hidden && !view) refresh(); }, 10000);
document.addEventListener('visibilitychange', () => { if (!document.hidden && !view) refresh().then(peek); });
