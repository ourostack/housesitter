// Draws the Macs. The first ones come with the page; after that it asks again every 10 seconds. For the owner, on a phone,
// this KVM's own Mac also carries `action`: its screen can be opened, and the one thing it needs can be started.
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

/** When a bad stretch began: the time today, else the day too. */
function since(at) {
  const d = new Date(at);
  const today = d.toDateString() === new Date().toDateString();
  return ` since ${d.toLocaleString([], { ...(today ? {} : { weekday: 'short' }), hour: 'numeric', minute: '2-digit' })}`;
}

/** Sets a line only when it changes, so a screen reader doesn't say it again. */
const say = (id, text) => { if ($(id).textContent !== text) $(id).textContent = text; };

function draw(macs) {
  const need = macs.filter((m) => ['bad', 'warn'].includes(m.tone));
  const rest = need.length - 1;
  say('summary', !need.length ? 'All well.' : `${need[0].name}: ${need[0].word.toLowerCase()}.${rest ? ` ${rest} other${rest === 1 ? ' needs' : 's need'} a look.` : ''}`);
  const next = el('div', '');
  next.append(...macs.map((m, i) => {
    const box = el('section', '');
    box.setAttribute('aria-labelledby', `mac-${i}`);
    const facts = [m.kind && `${m.kind[0].toUpperCase()}${m.kind.slice(1)}`, m.agent, m.watts != null && `${Math.round(m.watts)} W`, ago(m.at)].filter(Boolean).join(' · ');
    const p = el('p', '');
    p.append(el('strong', `${m.word}${m.since ? since(m.since) : ''}${m.note ? '.' : ''}`, m.tone), m.note ? ` ${m.note}` : '', el('br', ''), el('span', facts, 'quiet'));
    box.append(Object.assign(el('h2', m.name), { id: `mac-${i}` }), p);
    if ('action' in m) {
      const row = el('p', '', 'row');
      if (m.action) row.append(button(m.action[1], '', () => { if (m.action[0] !== 'power_cycle' || confirm(`Restart ${m.name}? Anything unsaved on it is lost.`)) open(m, m.action[0]); }));
      row.append(button('See its screen', m.action ? 'plain' : '', () => open(m)));
      box.append(row);
    }
    return box;
  }));
  if (next.innerHTML !== $('macs').innerHTML) $('macs').replaceChildren(...next.childNodes); // never swaps a button under a finger for the same one
}

function button(word, cls, press) {
  const b = el('button', word, `ouro-button ${cls}`);
  b.type = 'button';
  b.addEventListener('click', press);
  return b;
}

// The screen of this KVM's Mac: a fresh picture after everything you do, and every few seconds while you look.
const DOING = { unlock: 'Unlocking it…', power_cycle: "Making sure it's really frozen. This takes about two minutes, then it restarts.", power_on: 'Turning it on…', click: 'Clicking…', type: 'Typing…', key: 'Pressing it…' };
const DONE = { unlock: 'Unlocked.', power_cycle: 'Its power went off and on. It is starting.', power_on: 'Its power is on. It is starting.' };
const NO_PICTURE = 'No picture. The Mac may be off, or its display asleep. Return wakes it.';
let shown = null;
let size = null;
let waiting = 0;
let turn = Promise.resolve();

/** One at a time, in the order you did them: a tap during a picture waits for it, and is never lost. */
function ask(op, args) {
  waiting += 1;
  turn = turn.then(() => shown && send(op, args)).finally(() => { waiting -= 1; });
}

async function send(op, args) {
  if (op) $('said').textContent = DOING[op];
  try {
    const r = await fetch('/api/do', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(op ? { op, args } : {}) });
    const a = await r.json();
    if (!r.ok) throw new Error(a.error);
    size = a.picture && [a.w, a.h];
    $('shot').hidden = !a.picture;
    if (a.picture) $('shot').src = `data:image/jpeg;base64,${a.picture}`;
    if (op) $('said').textContent = a.ok ? DONE[op] || HINT : why(a.result);
    else if (!a.picture) $('said').textContent = NO_PICTURE;
    else if (['Getting its screen…', NO_PICTURE].includes($('said').textContent)) $('said').textContent = HINT;
  } catch (e) {
    $('said').textContent = e instanceof TypeError ? "Lost touch with the KVM. If you had started something, it carries on." : e.message;
  }
}

/** The sitter's reason, without the parts meant for a terminal. */
const why = (text) => `It didn't: ${String(text).replace(/^(refused|failed): /, '').split('. If you have looked')[0].split('; the screen was saved')[0]}.`;

const HINT = 'Tap the picture to click there.';

function open(m, op) {
  shown = m;
  history.pushState(null, ''); // so the phone's own Back comes back to the list
  $('shot').alt = `The screen of ${m.name}. Tap it to click there.`;
  $('shot').hidden = true;
  $('said').textContent = 'Getting its screen…';
  view();
  ask(op);
}

function view() {
  $('title').textContent = shown ? shown.name : 'Macs';
  $('macs').hidden = $('summary').hidden = !!shown;
  $('screen').hidden = !shown;
  scrollTo(0, 0);
}

$('back').addEventListener('click', () => history.back());
addEventListener('popstate', () => { shown = null; view(); refresh(); });
$('shot').addEventListener('click', (e) => ask('click', { x: Math.round((e.offsetX / $('shot').clientWidth) * size[0]), y: Math.round((e.offsetY / $('shot').clientHeight) * size[1]), w: size[0], h: size[1] }));
$('typing').addEventListener('submit', (e) => {
  e.preventDefault();
  ask('type', { text: $('text').value });
  $('text').value = '';
});
for (const b of document.querySelectorAll('[data-key]')) b.addEventListener('click', () => ask('key', { combo: b.dataset.key }));
setInterval(() => { if (shown && !waiting && !document.hidden) ask(); }, 4000);

let known = JSON.parse($('data').textContent).macs;
draw(known);

async function refresh() {
  try {
    const r = await fetch('/api/macs');
    if (!r.ok) throw new Error(r.status);
    known = (await r.json()).macs;
    draw(known);
  } catch {
    draw(known); // the ages keep counting
    say('summary', "Can't reach this KVM. Check that Tailscale is on; this is what it last said.");
  }
}
setInterval(refresh, 10000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
