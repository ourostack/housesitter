// Runs only for the lifetime of the installed check-in. The ordinary check-in and this one can finish in either order.
import path from 'node:path';
import { parentPort, receiveMessageOnPort, workerData } from 'node:worker_threads';
import { shareAsked, STEP_MS } from './asked.mjs';
import { checkIn, checkInNames, kvmsOf, netAgain, tailnet, TailnetUnavailable, takes } from './check-in.mjs';
import { loadConfig } from './config.mjs';
import { readJson } from './recovery.mjs';

const { fleet, dir } = workerData;
// No `name`: older KVMs must reject this rather than overwrite a full check-in with an empty one.
const { name, agent, full: original } = checkInNames(fleet);
const MINUTE = 60000, AGAIN_MS = 5000;
const probe = { asked_from: name, kind: fleet.kind, agent, full: original, takes: true };
let offer;

// Both threads use the same monotonic clock. A refusal outlives the minute in which it arrived.
const refused = new Map();
// Who should have the list and doesn't yet, since the last pass began. A refusal ends that too.
const owed = new Set();
let delivered = false;
function refuse(kvm, at) {
  owed.delete(kvm);
  if (!refused.has(kvm) || at > refused.get(kvm)) refused.set(kvm, at);
}
function allowed(kvm, started) {
  // The full check-in may have refused while this thread was blocked reading records.
  let pending;
  while ((pending = receiveMessageOnPort(parentPort))) receive(pending.message);
  return !refused.has(kvm) || started > refused.get(kvm);
}

function round() {
  const checked = new Map(), send = shareAsked(fleet.tell, agent, dir);
  const share = async (kvm, net, started) => {
    for (const { ok } of await send([{ kvm, ok: true, asked: true }], net, () => allowed(kvm, started))) {
      if (ok) { owed.delete(kvm); delivered = true; } else owed.add(kvm);
    }
  };
  return async (kvm, net, fullStart) => {
    if (!checked.has(kvm)) {
      const started = process.hrtime.bigint();
      const result = checkIn(probe, [{ kvm, online: true }], { fetchFn: net.fetchFn, wait: STEP_MS }).then(([answer]) => {
        if (!answer.asked && !answer.unanswered) refuse(kvm, process.hrtime.bigint());
        if (answer.unanswered && !answer.older) owed.add(kvm);
        if (!answer.ok) console.error(`${kvm} did not answer the list check-in: ${answer.why}`);
        return answer;
      });
      checked.set(kvm, { started, result });
    }
    const { started, result } = checked.get(kvm), answer = await result;
    if (answer.asked) return share(kvm, net, started);
    if (answer.unanswered && fullStart != null) return share(kvm, net, fullStart);
  };
}

async function refresh() {
  try {
    offer = null;
    owed.clear();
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
  } catch (e) { owed.add('every KVM'); console.error(`Could not check in for what the owner asked for: ${e.message}`); }
}

const full = new Set();
const stopped = Promise.withResolvers();
let ended = false;
stopped.promise.then(() => { ended = true; });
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
// Each minute, and sooner after a try that failed: on an overloaded Mac a few lost minutes in a row make the list five minutes old.
for (let misses = 0, last = false; ;) {
  const minute = Promise.withResolvers(), again = Promise.withResolvers();
  const timers = [setTimeout(minute.resolve, MINUTE)];
  await refresh();
  await Promise.all(full);
  misses = owed.size ? misses + 1 : 0;
  if (misses) timers.push(setTimeout(again.resolve, Math.min(MINUTE, AGAIN_MS * 2 ** (misses - 1))));
  await Promise.race([minute.promise, again.promise, stopped.promise]);
  // The check-in is over. launchd's next one can take minutes to get this far, so a list nobody has gets one more try.
  const once = ended && !last && !delivered && owed.size > 0;
  if (once) await Promise.race([minute.promise, again.promise]);
  timers.forEach(clearTimeout);
  if (ended && !once) break;
  last = once;
}
await Promise.all(full);
parentPort.close();
