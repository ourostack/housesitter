// The pretend KVM's web side, on 443, as root: enough of kvmd's API for adopt and status. Its SSH key call is real.
import fs from 'node:fs';
import https from 'node:https';
const keys = '/tmp/see/state/authorized_keys';
https.createServer({ key: fs.readFileSync('/tmp/see/key.pem'), cert: fs.readFileSync('/tmp/see/cert.pem') }, (q, a) => {
  let b = '';
  q.on('data', (d) => { b += d; });
  q.on('end', () => {
    const p = q.url.split('?')[0], ok = (result, h = {}) => { a.writeHead(200, { 'Content-Type': 'application/json', ...h }); a.end(JSON.stringify({ ok: true, result })); };
    if (p === '/api/init/is_inited') return ok({ is_inited: true });
    if (p === '/api/auth/login') return ok({}, { 'Set-Cookie': 'auth_token=pretend; Path=/' });
    if (p === '/api/info') return ok({ hw: { platform: { model: 'pretend KVM' } }, system: { kvmd: { version: '4.0' } } });
    if (p === '/api/hid') return ok({ online: true, keyboard: { online: true }, mouse: { online: true } });
    if (p === '/api/streamer') return ok({ streamer: { source: { online: true, resolution: { width: 1920, height: 1080 }, captured_fps: 30 } } });
    if (p === '/api/system/otg_functions') return ok({ start_cdrom: false, start_flash: false });
    if (p === '/api/streamer/snapshot') return ok('Finder File Edit View Go Window Help');
    if (p === '/api/system/ssh_key') {
      if (q.method === 'POST') { fs.writeFileSync(keys, b); return ok({}); }
      return ok({ ssh_key: fs.existsSync(keys) ? fs.readFileSync(keys, 'utf8') : '' });
    }
    a.writeHead(404); a.end();
  });
}).listen(443, '0.0.0.0', () => console.log('pretend KVM on 443'));
