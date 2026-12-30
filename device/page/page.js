// The app: the Macs, one Mac, its live screen, and the conversation with Housesitter. It asks every KVM it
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
async function ask(kvm, path, body, wait = 12000) {
  const r = await fetch(kvm + path, { signal: AbortSignal.timeout(wait), ...(body && { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify(body) }) });
  const a = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(a.error || `HTTP ${r.status}`), { said: a.error, refused: r.status < 500, status: r.status });
  return a;
}

// The Macs. Each KVM speaks for its own Mac; the rest of the list is what one of them has heard, this page's own first.
const kvmOf = (m) => { const at = m.page?.replace(/\/$/, ''); return at === location.origin ? '' : at; };
const answers = new Map();
let known = JSON.parse(localStorage.getItem('macs') || '[]');
const idOf = (m) => m.page || m.name;
let peeks = {};
const failed = {}; // what kept the last thing you started from reaching a KVM, until the next try

// Tailscale takes a moment to wake, so a KVM is only called unreachable once it has been asked for 15 seconds.
const silent = new Map();
const lost = (kvm) => Date.now() - (silent.get(kvm) ?? Date.now()) >= 15000;
// When each KVM last answered that it can't check who you are. It is there, so nobody is sent to its power and network,
// not even after one try it doesn't answer at all.
const unsure = new Map();
const identity = (kvm) => lost(kvm) && Date.now() - (unsure.get(kvm) ?? -Infinity) < 20000;
const UNSURE = "answers, but can't check who you are: Tailscale on it isn't saying who's asking. This keeps trying.";

function gather() {
  const [from, list] = [...answers].find(([, macs]) => macs) || [];
  if (!list) return known.map((m) => ({ ...m, reach: !lost(kvmOf(m)) }));
  return list.map((m) => {
    const kvm = m.here ? from : kvmOf(m);
    const own = answers.get(kvm)?.find((o) => o.here);
    if (kvm == null) return m;
    const page = new URL(kvm || '/', location.href).href;
    return { ...m, housesitter: known.find((k) => k.page === page)?.housesitter, ...own && { housesitter: null, ...own }, kvm, page, reach: !!own || !lost(kvm) };
  });
}

let asking = null;
function refresh() {
  asking ??= round().finally(() => { asking = null; });
  return asking;
}

let looked = 0; // when the last round ended

async function round() {
  // Nobody is asked while a conversation or live screen is open, so that time counts for nothing: what was known before still is.
  const away = Date.now() - looked;
  if (away > 16000) for (const times of [silent, unsure]) for (const [kvm, at] of times) times.set(kvm, at + away);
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
      if (!silent.has(kvm)) silent.set(kvm, Date.now());
      answers.set(kvm, await ask(kvm, '/api/macs', null, 5000).then((a) => {
        unsure.delete(kvm);
        return a.macs;
      }, (e) => {
        if (e.status === 503 && e.said === "Can't check your identity with Tailscale. Try again in a moment.") unsure.set(kvm, Date.now());
        else if (e.status) unsure.delete(kvm);
        return null;
      }));
      if (answers.get(kvm)) silent.delete(kvm);
      known = gather();
      if (late) draw();
    }));
  }
  clearTimeout(wait);
  looked = Date.now();
  for (const kvm of unsure.keys()) if (!asked.has(kvm)) unsure.delete(kvm);
  draw();
  if ([...silent.keys()].some((kvm) => !lost(kvm))) setTimeout(() => { if (!document.hidden) refresh(); }, 1000);
  if ([...answers.values()].some(Boolean)) localStorage.setItem('macs', JSON.stringify(known.map(({ page, kvm, housesitter, name, kind, agent, word, tone, note, at, since }) => ({ page, kvm, housesitter, name, kind, agent, word, tone, note, at, since }))));
}

const DOING = { unlock: 'Unlocking it…', power_cycle: "Making sure it's really frozen. This takes about two minutes, then it restarts.", power_on: 'Turning it on…' };

/** Which KVMs can't check who you are, in one sentence, or ''. */
function cannotCheck() {
  const them = known.filter((m) => m.page && identity(kvmOf(m)));
  return them.length ? `${them.length > 1 ? `${them.length} KVMs` : `${them[0].name}'s KVM`} can't check who you are.` : '';
}

/** What there is to say while no KVM gives a usable answer, or ''. What the Macs last said is not how they are now. */
function noAnswer() {
  if ([...answers.values()].some(Boolean)) return '';
  const kvms = [...new Set(['', ...known.filter((m) => m.page).map(kvmOf)])];
  if (!kvms.every(lost)) return 'Connecting…';
  if (kvms.every(identity)) return kvms.length > 1 ? "Your KVMs answer, but can't check who you are: Tailscale on them isn't saying who's asking. This keeps trying." : `Your KVM ${UNSURE}`;
  if (kvms.some(identity)) return `${cannotCheck() || "Your KVM can't check who you are."} Can't reach the rest: check that they have power and network.`;
  return "Can't reach any KVM. Check that Tailscale is on; this is what they last said.";
}

function draw() {
  const need = known.filter((m) => ['bad', 'warn'].includes(m.tone));
  const same = need.filter((m) => m.word === need[0].word);
  const rest = need.length - same.length;
  const names = same.length > 2 ? `${same[0].name} and ${same.length - 1} others` : same.map((m) => m.name).join(' and ');
  const who = cannotCheck();
  say('summary', noAnswer() || ((!known.length ? 'Looking for your Macs…' : !need.length ? (who ? '' : 'All well.') : `${names}: ${need[0].word.toLowerCase()}.${rest ? ` ${rest} other${rest === 1 ? ' needs' : 's need'} a look.` : ''}`) + (who && ` ${who}`)).trim());
  const chat = sitter();
  redraw('sitter', chat ? [row(Object.assign(new Image(), { src: '/icon-180.png', alt: '' }), 'Housesitter', [el('span', 'Ask about your Macs')], () => go('talk'))] : []);
  redraw('macs', known.map((m) => row(picture(m), m.name, [el('span', m.word, m.tone), m.since ? ` since ${when(m.since)}` : [cap(m.kind), m.agent].filter(Boolean).map((x) => ` · ${x}`).join('')], () => go('mac', idOf(m)))));
  if (view?.name === 'mac') mac();
}

/** The one Housesitter you talk to: this page's own KVM's, whose notifications this app gets, or else the first there is. */
const sitter = () => known.find((m) => m.housesitter && !m.kvm) || known.find((m) => m.housesitter);

/** Never swaps a button under a finger for the same one. */
function redraw(id, parts) {
  const next = el('div', '');
  next.append(...parts);
  if (next.innerHTML !== $(id).innerHTML) $(id).replaceChildren(...next.childNodes);
}

const CHEVRON = '<svg viewBox="0 0 12 20" aria-hidden="true"><path d="m2 2 8 8-8 8"/></svg>';
const DISPLAY = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 4h16v12H4zM9 20h6M12 16v4"/></svg>';

/** A row that opens something: its picture, a name and one line under it. */
function row(pic, name, line, open) {
  const b = el('button', '', 'row ouro-row ouro-focus-ring-inset');
  b.type = 'button';
  const words = el('span', '');
  const under = el('span', '', 'quiet');
  under.append(...line);
  words.append(el('span', name), under);
  b.append(pic, words);
  b.insertAdjacentHTML('beforeend', CHEVRON);
  b.addEventListener('click', open);
  return b;
}

/** A Mac's screen as it was a moment ago, or a drawing of one where there is none to show yet. */
function picture(m) {
  const box = el('span', '', 'shot');
  const got = 'action' in m && peeks[m.kvm];
  if (!got) box.innerHTML = DISPLAY;
  else {
    const img = Object.assign(new Image(), { src: got.src, alt: '' });
    Object.assign(img.dataset, { ouroAllow: 'dark-art', ouroAllowWhy: "It is that Mac's own screen, whatever theme the phone is in." });
    box.append(img);
  }
  return box;
}

/** One Mac: its screen, what it needs, and the facts. */
function mac() {
  const m = known.find((k) => idOf(k) === view.id);
  if (!m) return;
  const identityFailed = m.page && m.reach === false && identity(kvmOf(m));
  say('name', m.name);
  const parts = [];
  const yours = 'action' in m && !identityFailed;
  const got = yours && peeks[m.kvm];
  if (yours) {
    const shot = picture(m);
    shot.addEventListener('click', () => go('screen', view.id));
    parts.push(shot, el('p', got ? `Its screen at ${when(got.at)}` : m.kind === 'personal' ? 'Getting its screen…' : 'Its screen shows when you take over.', 'foot'));
  }
  const p = el('p', '');
  const bad = ['bad', 'warn'].includes(m.tone);
  if (!identityFailed || bad) p.append(el('strong', `${m.word}${m.since ? ` since ${when(m.since)}` : ''}${m.note ? '.' : ''}`, m.tone), m.note ? ` ${m.note}` : '');
  const news = m.doing ? DOING[m.doing] : failed[m.kvm] || m.did && Date.now() - m.did.at < 600000 && m.did.text;
  if (news && !identityFailed) p.append(el('br', ''), news);
  if (identityFailed) p.append(...(bad ? [el('br', '')] : []), `Its KVM ${UNSURE}${bad ? ' Until then, this is the last that was heard.' : ''}`);
  else if (m.page && m.reach === false) p.append(el('br', ''), "Your phone can't reach its KVM, so this is the last that was heard. Check Tailscale, then the KVM's power and network.");
  parts.push(p);
  if (yours) {
    const does = m.action && !m.doing;
    const row = el('div', '', 'stack');
    if (does) row.append(button(m.action[1], '', () => start(m)));
    row.append(button('Take over', does ? 'ouro-button-secondary' : '', () => go('screen', view.id)));
    parts.push(row);
  }
  const facts = el('dl', '', 'rows');
  for (const [k, v] of [['Used for', cap(m.kind)], ['Agent', m.agent], ['Power', !identityFailed && m.watts != null && `${Math.round(m.watts)} W`], ['Last seen', cap(ago(m.at).replace('seen ', ''))]]) {
    if (!v) continue;
    const row = el('div', '', 'row');
    row.append(el('dt', k), el('dd', v));
    facts.append(row);
  }
  parts.push(facts);
  if (!m.page && !m.note?.includes('KVM')) parts.push(el('p', "It has no KVM, so you can't take it over from here.", 'foot'));
  redraw('about', parts);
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

// One view at a time, each a step in the phone's own history, so its Back and its edge swipe work.
let view = null; // { name, id, close }
const VIEWS = { mac, talk: () => talk(sitter()), screen: (id) => screen(known.find((m) => idOf(m) === id)) };
let top = 0; // how far down the list you were

function show(to) {
  if (!view) top = scrollY;
  view?.close?.();
  view = to?.name && { ...to };
  for (const id of ['list', 'mac', 'talk', 'screen']) $(id).hidden = id !== (view?.name || 'list');
  document.documentElement.classList.toggle('dark', view?.name === 'screen'); // whatever theme the phone is in, black around a live picture
  scrollTo(0, view ? 0 : top);
  if (view) view.close = VIEWS[view.name](view.id);
  bar();
}

/** The phone's status bar, above the app, takes the colour of the view under it. */
function bar() {
  const under = ['talk', 'screen'].includes(view?.name) ? $(view.name) : document.body;
  document.querySelector('[name=theme-color]').content = getComputedStyle(under).backgroundColor;
}
bar();
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', bar);

/** Slides the next view in from the right and back out, as iPhone apps do, unless the phone's own swipe already showed it. */
function slide(to, way) {
  if (!document.startViewTransition || matchMedia('(prefers-reduced-motion: reduce)').matches) return show(to);
  document.documentElement.dataset.way = way;
  document.startViewTransition(() => show(to));
}
function go(name, id) {
  if (history.state?.name === name) return; // a double tap opens it once
  history.pushState({ name, id }, '');
  slide({ name, id }, 'in');
}
history.scrollRestoration = 'manual';
history.replaceState(null, '');
addEventListener('popstate', (e) => {
  if (e.hasUAVisualTransition) show(e.state);
  else slide(e.state, 'out');
  if (!view || view.name === 'mac') refresh().then(peek);
});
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
  let available = false;
  let elsewhere = null;
  const mayLeave = () => !sending && !asking && !had.working && !had.asks.length && !had.said.some((s) => s.state === 'waiting');

  const alternative = async () => {
    const tailnet = location.hostname.slice(location.hostname.indexOf('.') + 1);
    let unconfirmed = null;
    for (const kvm of new Set(known.map(kvmOf).filter((k) => k != null && k !== m.kvm))) {
      const url = new URL(kvm || '/', location.href);
      if (url.protocol !== 'https:' || url.port !== '8443' || !url.hostname.endsWith(`.${tailnet}`) || url.username || url.password) continue;
      try {
        const { macs } = await ask(kvm, '/api/macs', null, 3000);
        const own = macs.find((s) => s.here);
        if (!own?.housesitter || own.housesitter !== m.housesitter) continue;
        const next = { page: new URL('/#talk', url).href, answering: false };
        try {
          await ask(kvm, '/api/talk?notice', null, 3000);
          return { ...next, answering: true };
        } catch (e) {
          // A peer may refuse cross-origin chat even though its own page works. Never mark its conversation read.
          if (!e.status || e.status === 403) unconfirmed ??= next;
        }
      } catch {
        // A remembered address alone is not enough: this owner must still have the same Housesitter there.
      }
    }
    return unconfirmed;
  };

  const paint = () => {
    const rows = [];
    let last = 0;
    for (const s of [...had.said, ...(sending ? [{ from: 'me', text: sending.text }] : [])]) {
      const at = s.at && Date.parse(s.at);
      if (at && at - last > 3600000) rows.push(el('p', when(at), 'ouro-message-note'));
      last = at || last;
      if (s.about) rows.push(el('p', `About ${s.about}`, 'ouro-message-note'));
      const row = el('p', '', s.from === 'app' ? 'ouro-message-note' : 'ouro-message');
      if (s.from === 'me') row.dataset.from = 'me';
      if (s.from !== 'app') row.append(el('span', s.from === 'me' ? 'You: ' : 'Housesitter: ', 'ouro-sr-only'));
      row.append(s.text);
      rows.push(row);
      if (s.state) rows.push(el('p', s.state === 'waiting' ? 'Not read yet' : 'Read', 'ouro-message-note'));
    }
    if (!rows.length) rows.push(el('p', `Housesitter looks after your Macs. Ask how they are doing, or for help with one.`, 'ouro-message-note'));
    for (const a of had.asks) {
      const row = el('p', `${a.text}?`, 'ouro-message-note');
      const reply = el('p', '', 'ouro-button-row');
      for (const [word, allow] of [['Allow once', true], ["Don't", false]]) {
        const b = button(word, allow ? '' : 'ouro-button-secondary', () => send({ ask: a.id, allow }));
        b.disabled = !available;
        reply.append(b);
      }
      rows.push(row, reply);
    }
    if (had.working && !had.asks.length) rows.push(el('p', 'Housesitter is working on it…', 'ouro-message-note'));
    if (canPush && !m.kvm && had.said.length) {
      const offer = el('p', '', 'ouro-button-row');
      offer.append(button('Notify me when it answers', 'ouro-button-secondary', () => notify().catch(() => { trouble = "This phone didn't turn notifications on. You can in Settings, under Notifications."; }).then(paint)));
      rows.push(offer);
    }
    if (trouble || unsure) rows.push(el('p', unsure ? 'Checking whether this was sent. If this stays, check that Tailscale is on.' : trouble, 'ouro-message-note'));
    if (!available && elsewhere && mayLeave()) {
      const row = el('p', `${elsewhere.answering ? "Housesitter answers on another KVM's page." : "Housesitter has another KVM page you can try."} Messages and drafts stay on this page. `, 'ouro-message-note');
      const link = el('a', 'Open the other page');
      link.href = elsewhere.page;
      row.append(link);
      rows.push(row);
    }
    $('write').querySelector('button').disabled = !available || !!sending || !!had.asks.length;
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
      available = true;
      elsewhere = null;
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
      available = false;
      trouble = e.said || "Can't reach Housesitter. Check that Tailscale is on.";
      const canCheck = mayLeave() && !(e.status && e.status < 500) && e.said !== "Can't check your identity with Tailscale. Try again in a moment.";
      if (!canCheck) elsewhere = null;
      paint();
      if (canCheck) {
        const next = await alternative();
        if (over) return;
        elsewhere = next;
      }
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
    if (!available) return;
    if (body.text) asking = true;
    try {
      await ask(m.kvm, '/api/talk', body);
    } catch (e) {
      if (over) return;
      if (!body.text) trouble = `Not sent. ${e.said || "Can't reach Housesitter."}`;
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
    if (!available || sending || had.asks.length || !text) return;
    const next = { text, id: crypto.randomUUID() };
    keep(m.kvm, { draft: '', sending: next }); // saved before the first try
    sending = next;
    $('words').value = '';
    trouble = '';
    paint();
    send(sending);
  };
  paint();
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
const answered = () => { if (sitter() && view?.name !== 'talk') go('talk'); };
navigator.serviceWorker?.addEventListener('message', answered);
refresh().then(() => { if (location.hash === '#talk') { history.replaceState(null, '', '/'); answered(); } }).then(peek);
if ('PushManager' in self && Notification.permission === 'granted') notify().catch(() => {}); // the phone's address for us can change
setInterval(() => { if (!document.hidden && (!view || view.name === 'mac')) refresh(); }, 10000);
document.addEventListener('visibilitychange', () => { silent.clear(); unsure.clear(); if (!document.hidden && (!view || view.name === 'mac')) refresh().then(peek); });
