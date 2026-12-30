// Synthetic acceptance only. No real records, credentials, external relay or network enrollment.
import http from 'node:http';
import { asked } from '../src/asked.mjs';
import { publishAsked } from '../src/sealed-asked.mjs';

const machine = 'synthetic-devbox', key = Buffer.alloc(32, 7), began = Date.now();
let sequence = 0;
async function report(quiet) {
  const at = quiet ? began - 10 * 60000 : Date.now();
  const records = {
    friends: [{ id: 'owner', kind: 'human', trustLevel: 'family', externalIds: [{ provider: 'local' }] }],
    asks: [{ id: 'shed', origin: { friendId: 'owner' }, words: 'Paint the shed', createdAt: new Date(at - 60000).toISOString(), updatedAt: new Date(at).toISOString(), steps: [{ step: 'Paint the door', done: false }] }],
    tasks: [{ id: 'job', enabled: true, status: 'running', trust: 'family', machine_id: machine, prompt: 'Promise-Step: shed#1' }],
    machine, leave: [],
  };
  let envelope;
  await publishAsked({
    policy: () => ({ enabled: true, fields: ['asks'], askIds: ['shed'] }),
    read: () => ({ ...asked(records, { now: at }).report, agent: 'Birch', mac: 'Synthetic devbox' }),
    send: (value) => { envelope = value; }, key, machine, sequence: ++sequence, now: () => at,
  });
  return envelope;
}

if (process.argv.includes('--fixture')) {
  console.log(JSON.stringify([await report(false)]));
} else {
  const quiet = await report(true);
  const server = http.createServer(async (request, response) => {
    try {
      const envelope = request.url === '/quiet' ? quiet : await report(false);
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify([envelope]));
    } catch (error) {
      console.error(error.message);
      response.writeHead(500);
      response.end();
    }
  });
  server.listen(4192, '127.0.0.1', () => console.log('Synthetic sealed reports on loopback port 4192.'));
}
