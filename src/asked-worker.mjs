// Runs only for the lifetime of the installed check-in. The ordinary check-in and this one can finish in either order.
import path from 'node:path';
import { parentPort, receiveMessageOnPort, workerData } from 'node:worker_threads';
import { shareAsked } from './asked.mjs';
import { checkIn, checkInNames, kvmsOf, netAgain, tailnet, TailnetUnavailable, takes } from './check-in.mjs';
import { loadConfig } from './config.mjs';
import { readJson } from './recovery.mjs';

const { fleet, dir } = workerData;
// No `name`: older KVMs must reject this rather than overwrite a full check-in with an empty one.
const { name, agent, full: original } = checkInNames(fleet);
const probe = { asked_from: name, kind: fleet.kind, agent, full: original, takes: true };
let offer;

// Both threads use the same monotonic clock. A refusal outlives the minute in which it arrived.
const refused = new Map();
function refuse(kvm, at) {
  if (!refused.has(kvm) || at > refused.get(kvm)) refused.set(kvm, at);
}
function allowed(kvm, started) {
  // The full check-in may have refused while this thread was blocked reading records.
  let pending;
  while ((pending = receiveMessageOnPort(parentPort))) receive(pending.message);
  return !refused.has(kvm) || started > refused.get(kvm);
}

function round() {
  const checked = new Map(), share = shareAsked(fleet.tell, agent, dir);
  return async (kvm, net, fullStart) => {
    if (!checked.has(kvm)) {
      const started = process.hrtime.bigint();
      const result = checkIn(probe, [{ kvm, online: true }], net).then(([answer]) => {
        if (!answer.asked && !answer.unanswered) refuse(kvm, process.hrtime.bigint());
        if (!answer.ok) console.error(`${kvm} did not answer the list check-in: ${answer.why}`);
        return answer;
      });
      checked.set(kvm, { started, result });
    }
    const { started, result } = checked.get(kvm), answer = await result;
    if (answer.asked) return share([answer], net, () => allowed(kvm, started));
    if (answer.unanswered && fullStart != null) return share([{ kvm, ok: true, asked: true }], net, () => allowed(kvm, fullStart));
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
const stopped = Promise.withResolvers();
function receive(admission) {
  if (!admission) { stopped.resolve(); return; }
  if (!admission.asked) { refuse(admission.kvm, admission.at); return; }
  if (offer) {
    const net = netAgain({ ...admission, kvms: [admission.kvm] });
    const pending = offer(admission.kvm, net, admission.at).finally(() => full.delete(pending));
    full.add(pending);
  }
}
parentPort.on('message', receive);
tick();
const timer = setInterval(tick, 60000);
await stopped.promise;
clearInterval(timer);
await Promise.all([pass, ...full]);
parentPort.close();
