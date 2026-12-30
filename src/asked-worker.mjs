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
let offer;

function round() {
  const checked = new Map(), share = shareAsked(fleet, dir);
  return async (kvms, net, admitted = []) => {
    await Promise.all(kvms.filter((k) => k.online).map(async (k) => {
      if (!checked.has(k.kvm)) checked.set(k.kvm, checkIn(probe, [k], net));
      const [answer] = await checked.get(k.kvm);
      // Only older pages that don't know this request need the full check-in's answer. It can arrive after a refusal.
      if (answer.legacy) return share(admitted.filter((a) => a.kvm === k.kvm), net);
      if (!answer.ok) console.error(`${k.kvm} did not answer the list check-in: ${answer.why}`);
      else await share([answer], net);
    }));
  };
}

async function refresh() {
  try {
    offer = null;
    const current = loadConfig().fleet;
    if (current?.tell !== fleet.tell || !takes(fleet.tell)) return;
    offer = round();
    let net;
    try { net = tailnet(); }
    catch (e) {
      if (!(e instanceof TailnetUnavailable)) throw e;
      net = netAgain(readJson(path.join(dir, 'check-in-tailnet.json')));
      if (!net) throw e;
    }
    await offer(net.kvms ?? kvmsOf(net.status), net);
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
  if (offer) {
    const net = netAgain(admission);
    full = offer(net.kvms, net, admission.answers).finally(() => { full = null; });
  }
}));
clearInterval(timer);
await Promise.all([pass, full]);
parentPort.close();
