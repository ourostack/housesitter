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
// Once the check-in is over, no step begins after this long: launchd starts the next one only when this process ends, and the
// page calls a Mac quiet after five minutes without one.
const AFTER_MS = 2 * STEP_MS;
const EVERY = 'every KVM';
const probe = { asked_from: name, kind: fleet.kind, agent, full: original, takes: true };
let offer;

// Both threads use the same monotonic clock. A refusal outlives the minute in which it arrived.
const refused = new Map();
// Who should have the list and doesn't yet, since the last pass began. A refusal ends that too.
const owed = new Set();
let delivered = false, late = false;
function refuse(kvm, at) {
  owed.delete(kvm);
  if (!refused.has(kvm) || at > refused.get(kvm)) refused.set(kvm, at);
}
function allowed(kvm, started) {
  // The full check-in may have refused while this thread was blocked reading records.
  let pending;
  while ((pending = receiveMessageOnPort(parentPort))) receive(pending.message);
  return !late && (!refused.has(kvm) || started > refused.get(kvm));
}

function round() {
  const checked = new Map(), send = shareAsked(fleet.tell, agent, dir);
  const share = async (kvm, net, started, retry = true) => {
    for (const { ok } of await send([{ kvm, ok: true, asked: true }], net, () => allowed(kvm, started))) {
      if (ok) { owed.delete(kvm); delivered = true; } else if (retry) owed.add(kvm);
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
    if (answer.unanswered && fullStart != null) return share(kvm, net, fullStart, !answer.older); // only a full check-in can ask an older one again
  };
}

async function refresh(only) {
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
    await Promise.all(kvms.filter((k) => k.online && (!only || only.has(k.kvm))).map(({ kvm }) => offer(kvm, net)));
  } catch (e) { owed.add(EVERY); console.error(`Could not check in for what the owner asked for: ${e.message}`); }
}

const full = new Set();
const fullDone = async () => { while (full.size) await Promise.all(full); }; // more can start during the wait
const stopped = Promise.withResolvers();
let ended = false;
stopped.promise.then(() => { ended = true; });
const over = stopped.promise.then(() => after(AFTER_MS).done).then(() => { late = true; });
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
function after(ms) {
  const wait = { over: false };
  wait.done = new Promise((resolve) => { setTimeout(() => { wait.over = true; resolve(); }, ms).unref(); });
  return wait;
}
// Every KVM each minute, and sooner those a try failed for: on an overloaded Mac a few lost minutes in a row make the list five
// minutes old. A pass can take longer than a minute there, so there is always a rest after one.
let minute;
for (let misses = 0, last = false; ;) {
  const everyone = !minute || minute.over || owed.has(EVERY);
  if (everyone) minute = after(MINUTE);
  await refresh(everyone ? null : new Set(owed));
  await fullDone();
  misses = owed.size ? misses + 1 : 0;
  const least = after(AGAIN_MS), again = after(AGAIN_MS * 2 ** Math.min(misses - 1, 4));
  const rested = () => least.over && (minute.over || (owed.size > 0 && again.over));
  while (!ended && !rested()) {
    await Promise.race([stopped.promise, ...[least, again, minute].filter((x) => !x.over).map((x) => x.done)]);
    await fullDone(); // the full check-in can let a KVM have the list meanwhile
  }
  if (ended) {
    // launchd's next check-in can take minutes to get this far, so a list nobody has gets one more try.
    if (last || delivered || !owed.size) break;
    last = true;
    await Promise.race([least.done, over]);
    if (late) break;
  }
}
await fullDone();
parentPort.close();
