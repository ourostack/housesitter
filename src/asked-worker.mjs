// Runs only for the lifetime of the installed check-in. The ordinary check-in and this one can finish in either order.
import os from 'node:os';
import path from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { shareAsked } from './asked.mjs';
import { checkIn, kvmsOf, netAgain, tailnet, TailnetUnavailable, takes } from './check-in.mjs';
import { loadConfig } from './config.mjs';
import { readJson } from './recovery.mjs';

const { fleet, dir } = workerData;
// No `name`: older KVMs must reject this rather than overwrite a full check-in with an empty one.
const probe = { asked_from: fleet.name || os.hostname().replace(/\.local$/, ''), kind: fleet.kind, agent: fleet.agent || fleet.tell, takes: true };
let share;

async function refresh() {
  try {
    share = null;
    const current = loadConfig().fleet;
    if (current?.tell !== fleet.tell || !takes(fleet.tell)) return;
    share = shareAsked(fleet, dir);
    let net;
    try { net = tailnet(); }
    catch (e) {
      if (!(e instanceof TailnetUnavailable)) throw e;
      net = netAgain(readJson(path.join(dir, 'check-in-tailnet.json')));
      if (!net) throw e;
    }
    const kvms = net.kvms ?? kvmsOf(net.status);
    await Promise.all(kvms.filter((k) => k.online).map(async (k) => {
      const answers = await checkIn(probe, [k], net);
      if (!answers[0].ok) console.error(`${k.kvm} did not answer the list check-in: ${answers[0].why}`);
      await share(answers, net);
    }));
  } catch (e) { console.error(`Could not check in for what the owner asked for: ${e.message}`); }
}

let pass, full;
function tick() {
  if (!pass && !full) pass = refresh().finally(() => { pass = null; });
}
tick();
const timer = setInterval(tick, 60000);
await new Promise((resolve) => parentPort.on('message', (admission) => {
  if (!admission) { resolve(); return; }
  if (share) full = share(admission.answers, netAgain(admission)).finally(() => { full = null; });
}));
clearInterval(timer);
await Promise.all([pass, full]);
parentPort.close();
