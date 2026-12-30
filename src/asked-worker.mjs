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
  const checked = new Map(), refused = new Set(), share = shareAsked(fleet, dir);
  return async (kvm, net, asked) => {
    // A refusal on either request wins over a delayed grant from the other one.
    if (asked === false) { refused.add(kvm); return; }
    if (refused.has(kvm)) return;
    if (!checked.has(kvm)) checked.set(kvm, checkIn(probe, [{ kvm, online: true }], net));
    const [answer] = await checked.get(kvm);
    if (refused.has(kvm)) return;
    if (answer.ok) return share([answer], net);
    if (answer.unanswered && asked === true) return share([{ kvm, ok: true, asked }], net);
    if (asked === undefined) console.error(`${kvm} did not answer the list check-in: ${answer.why}`);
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
    const kvms = net.kvms ?? kvmsOf(net.status);
    await Promise.all(kvms.filter((k) => k.online).map(({ kvm }) => offer(kvm, net)));
  } catch (e) { console.error(`Could not check in for what the owner asked for: ${e.message}`); }
}

let pass;
const full = new Set();
function tick() {
  if (!pass && !full.size) pass = refresh().finally(() => { pass = null; });
}
tick();
const timer = setInterval(tick, 60000);
await new Promise((resolve) => parentPort.on('message', (admission) => {
  if (!admission) { resolve(); return; }
  if (offer) {
    const net = netAgain({ ...admission, kvms: [admission.kvm] });
    const pending = offer(admission.kvm, net, admission.asked).finally(() => full.delete(pending));
    full.add(pending);
  }
}));
clearInterval(timer);
await Promise.all([pass, ...full]);
parentPort.close();
