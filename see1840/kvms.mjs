// Stand-in KVMs a, b and c on one port, told apart by name. A name in /tmp/down gets its connection cut.
import fs from 'node:fs'; import https from 'node:https';
https.createServer({ key: fs.readFileSync('/tmp/k.pem'), cert: fs.readFileSync('/tmp/c.pem') }, (q, s) => {
  const who = (q.headers.host || '').split('.')[0];
  if (fs.readFileSync('/tmp/down', 'utf8').includes(who)) return q.socket.destroy();
  q.on('data', () => {}); q.on('end', () => {
    if (q.method === 'POST' && q.url === '/api/check-in') fs.appendFileSync('/tmp/got', `${who}\n`);
    s.setHeader('content-type', 'application/json'); s.end(q.method === 'POST' ? '{"ok":true}' : '{"own":{"name":"Other"},"macs":[]}');
  });
}).listen(8443);
