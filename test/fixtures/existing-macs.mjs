// Ordinary check-ins for the simulator. Only the Mac's settings and the transport are fakes.
import { checkIn, record } from '../../src/check-in.mjs';

for (const agent of ['Birch', 'Birchwood']) {
  const hostname = `${agent.toLowerCase()}-mini`;
  const run = (cmd) => ({ stdout: cmd.endsWith('scutil') ? hostname : 'Model Name: Mac mini\n' });
  const rec = record({ fleet: { agent, kind: 'personal' }, hostname: `${hostname}.local`, freeGb: 200, run });
  const [answer] = await checkIn(rec, [{ kvm: 'sample.invalid', online: true }], {
    fetchFn: async (_, { body }) => { console.log(body); return { ok: true }; },
  });
  if (!answer.ok) throw new Error(answer.why);
}
