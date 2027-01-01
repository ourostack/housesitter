import http from 'node:http';
import { pathToFileURL } from 'node:url';

// A synthetic service contract, not the production board or its decision engine.
export function ideasSample() {
  let requests = [], yours = [], failing = false;
  return http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const reply = (status, value) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(value));
    };
    if (url.pathname === '/sample/reset') {
      requests = []; yours = []; failing = url.searchParams.has('fail');
      return reply(200, { ok: true });
    }
    if (url.pathname === '/sample/requests') return reply(200, requests);
    if (url.pathname !== '/v1/boards/rehearsal' && !url.pathname.startsWith('/v1/boards/rehearsal/')) return reply(404, { code: 'not_found' });
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    requests.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), body: body ? JSON.parse(body) : null });
    if (failing) return reply(503, { ok: false });
    if (req.method === 'GET' && url.pathname === '/v1/boards/rehearsal') return reply(200, { open: true, readBy: ['Cloudflare'], yours, others: [], more: false, new: null });
    if (req.method === 'POST' && url.pathname.endsWith('/ideas')) {
      const draft = JSON.parse(body);
      let mine = yours.find(idea => idea.id === draft.id);
      if (!mine) {
        mine = { id: draft.id, words: draft.words, state: 'sent', unseen: false, canChange: true };
        yours.unshift(mine);
      }
      return reply(200, mine);
    }
    if (req.method === 'POST' && url.pathname.endsWith('/seen')) return reply(200, { ok: true });
    return reply(404, { code: 'not_found' });
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const server = ideasSample();
  server.listen(4194, '127.0.0.1', () => console.log('Synthetic Ideas service on 127.0.0.1:4194'));
  const end = () => server.close(() => process.exit(0));
  process.on('SIGTERM', end);
  process.on('SIGINT', end);
}
