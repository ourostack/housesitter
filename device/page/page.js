// Draws the Macs. The first ones come with the page; after that it asks again every 10 seconds.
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

function draw(macs) {
  const need = macs.filter((m) => ['bad', 'warn'].includes(m.tone));
  $('summary').textContent = !need.length ? 'All well.' : need.length === 1 ? `${need[0].name} needs a look.` : `${need.length} of ${macs.length} need a look.`;
  $('macs').replaceChildren(...macs.map((m, i) => {
    const box = el('section', '');
    box.setAttribute('aria-labelledby', `mac-${i}`);
    const facts = [m.kind && `${m.kind[0].toUpperCase()}${m.kind.slice(1)}`, m.agent, m.watts != null && `${Math.round(m.watts)} W`, ago(m.at)].filter(Boolean).join(' · ');
    const p = el('p', '');
    p.append(el('strong', m.note ? `${m.word}.` : m.word, m.tone), m.note ? ` ${m.note}` : '', el('br', ''), el('span', facts, 'quiet'));
    box.append(Object.assign(el('h2', m.name), { id: `mac-${i}` }), p);
    return box;
  }));
}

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
    $('summary').textContent = "Can't reach this KVM. Check that Tailscale is on; this is what it last said.";
  }
}
setInterval(refresh, 10000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
