// Keeps the app itself on the phone, so it opens when the KVM it came from is down and can ask the others. While
// that KVM answers, the app is always its current one. What the KVMs say is never kept here.
const FILES = ['/', '/page.js', '/live.js', '/brand.css', '/app.webmanifest', '/favicon.svg', '/icon-180.png', '/icon-512.png', '/ouro/ouro-base.css', '/ouro/ouro-theme.css', '/ouro/ouro-plain.css', '/ouro/ouro-fragment-focus.js'];
const kept = caches.open('app');
let down = 0;

addEventListener('install', (e) => { skipWaiting(); e.waitUntil(kept.then((c) => c.addAll(FILES))); });
addEventListener('activate', (e) => e.waitUntil(clients.claim()));
addEventListener('fetch', (e) => {
  const { origin, pathname } = new URL(e.request.url);
  if (origin !== location.origin || !FILES.includes(pathname)) return;
  const live = fetch(e.request).then(async (r) => { if (r.ok) await (await kept).put(pathname, r.clone()); return r; });
  const copy = () => kept.then((c) => c.match(pathname));
  e.waitUntil(live.catch(() => {}));
  // The first file to wait too long answers for the rest, so a KVM that is down costs one wait, not one a file.
  const late = new Promise((done) => { setTimeout(done, Date.now() < down ? 0 : 1500); }).then(async () => { down = Date.now() + 10000; return (await copy()) || live; });
  e.respondWith(Promise.race([live, late]).catch(async () => (await copy()) || Response.error()));
});

// Housesitter answered, or waits for your leave. The push carries no words; they come from the KVM, when Tailscale is on.
addEventListener('push', (e) => e.waitUntil((async () => {
  const [title, body] = await fetch('/api/talk', { signal: AbortSignal.timeout(8000) }).then((r) => r.json())
    .then(({ asks, said }) => (asks.length ? ['Housesitter needs your OK', asks[0].text] : ['Housesitter', said.findLast((s) => s.from !== 'me').text]))
    .catch(() => ['Housesitter', 'Has something for you. Turn on Tailscale to read it.']);
  await registration.showNotification(title, { body, tag: 'housesitter', icon: '/icon-180.png' });
})()));
addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil(clients.matchAll({ type: 'window' }).then(async ([open]) => { if (open) { await open.focus(); open.postMessage('talk'); } else await clients.openWindow('/#talk'); }));
});
