// The made-up KVM (8443) and Worker (443). It writes down what each is told.
import fs from 'node:fs';
import https from 'node:https';
const tls = { key: fs.readFileSync('/tmp/try/key.pem'), cert: fs.readFileSync('/tmp/try/cert.pem') };
const phone = `${'a'.repeat(64)}.${'b'.repeat(32)}.${'c'.repeat(64)}`; // <phone>.<copy>.<proof>, as a KVM gives it
const serve = (who, port, answer) => https.createServer(tls, async (req, res) => {
  let body = '';
  for await (const d of req) body += d;
  if (req.url !== '/ping') fs.appendFileSync('/tmp/try/heard.log', `${JSON.stringify({ who, at: Date.now(), url: req.url, body: body ? JSON.parse(body) : null })}\n`);
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(answer(req, body)));
}).listen(port);
fs.writeFileSync('/tmp/try/heard.log', '');
fs.chmodSync('/tmp/try/heard.log', 0o666);
serve('kvm', 8443, (req) => (req.url === '/api/macs' ? { own: null, macs: [] } : { house: [phone] }));
serve('worker', 443, (req, body) => (body ? { watched: true } : {}));
