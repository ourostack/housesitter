// When memory runs out, macOS pauses the largest apps, waits for a person and says so in a box. On a Mac nobody sits at,
// messages then stop. This tells a paused app to carry on, closes that box and tells the agent, who decides what to do about
// the memory. Nothing here quits an app on purpose; a press through the KVM that lands late can (docs/usage.md).
//
// Once a minute it also writes down how full macOS's table of compressed memory is, and tells the agent once as it fills (#2022):
// a Mac whose table is full can restart from a kernel panic, and the memory level alone can't tell that from a slow Mac.
//
// It is a job of its own that never ends (`node src/memory.mjs --watch <state folder>`), which the check-in or the heartbeat
// adds. As a step of theirs a look could come seven minutes after the one before on a busy Mac, and a message that waits for a
// paused app is lost after two (#1789). It looks at the apps and at the box side by side: closing the box can take a minute.
//
// Measuring the memory and sending a message can take minutes on a busy Mac, and the next look must not wait for them. So they
// are a process of their own (`node src/memory.mjs <state folder> <agent> <name>`), which alone writes what was told.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, macName } from './config.mjs';
import { agentLoaded, agentPath, hhmm, installAgent, iso, readJson, realTell, recordIncident, run, uninstallAgent, writeJson } from './recovery.mjs';
import { closeWithKvm, letGoWithKvm, NOT_YET, unfinished } from './memory-box-kvm.mjs';
import { clearMarks } from './memory-marks.mjs';
import { onScreen, SCREEN } from './prompts.mjs';

const PROGRAM = fileURLToPath(import.meta.url);
export const APPS = ['Orca', 'BlueBubbles', 'Messages', 'GitHub Copilot'];
export const WATCH = 'bot.ouro.housesitter.memory';
const SEC = 1000, MIN = 60 * SEC, HOUR = 60 * MIN;
const LOOK = 8, UNKNOWN = 5 * MIN, IDLE = 5 * MIN, RETRY = 5 * MIN, PRESSES = 5; // a message takes less than RETRY, so two are never sent at once
const EVERY = 10 * SEC, AGAIN = 5 * SEC, FAILS = 5; // a look can take 38 seconds to fail, and one that fails must not cost the two minutes
const fileOf = (state) => path.join(state, 'memory.json');
const toldOf = (state) => path.join(state, 'memory-told.json');
export const tableOf = (state) => path.join(state, 'memory-table.jsonl');
// macOS keeps compressed memory in a table of a fixed number of segments. XNU calls a table more than 98% full "nearing limit":
// it then stops programs to free memory, and a panic report marks it BAD (osfmk/vm/vm_compressor.c, osfmk/kern/debug.c). On
// 30 December 2026 a Mac restarted from a kernel panic with it 99% full (#2022). A busy Mac that was well, up for almost 7 days,
// was at 35%, and one just started at 7%. How fast a table fills is not known yet: SPEAK lies between the highest share seen on a
// Mac that was well and the share where macOS acts, and the readings in memory-table.jsonl are there to move it.
export const SPEAK = 0.7, QUIET = 0.5; // said once as it reaches SPEAK, and again only after it has fallen below QUIET
const KEEP = 48 * HOUR;
// A provisional reporting floor for #2150, not a measured usual size or a reason to restart anything.
const SYSTEM_LARGE = 1, SAMPLE_GAP = 3 * MIN;
const processEvent = (e) => e.key.startsWith('process memory ');
const pct = (share) => `${Math.floor(share * 100)}%`;
const and = (names) => names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;

/** What macOS says of one process (proc_pidinfo, PROC_PIDTASKALLINFO): when it started, how many turns it had on a processor,
 *  whether a debugger holds it, whether a signal stopped it (SSTOP) and whether macOS paused it for want of memory (PROC_FLAG_PA_SUSP). */
export function reading(base64) {
  const b = Buffer.from(base64, 'base64'), flags = b.readUInt32LE(0);
  return { traced: !!(flags & 2), mark: !!(flags & 0x1000), stopped: b.readUInt32LE(4) === 4, started: `${b.readBigUInt64LE(120)}.${b.readBigUInt64LE(128)}`, turns: b.readInt32LE(216) };
}

const running = (apps) => (apps.length ? `${and([...new Set(apps.map((x) => x.app))])} still ran after it` : `None of ${and(APPS)} ran before it`);
const same = (list, x) => list.find((y) => y.app === x.app && y.pid === x.pid && y.started === x.started);
const still = (a, b) => !!a && !!b && a.turns === b.turns;
// A press through the KVM (st.kvm). `before`: the apps in the last reading known to be from before it landed. `ended`: those that have
// ended since, missing until a look has read it. `late`: it can still land. `landed`: macOS counted it. `seen`: a reading that may be
// from before it landed. `until`: what is seen later is not put down to it. `gone`: its box is gone. `told`: and that was said to be its doing.
// `unread`: what it did was not read in time.
// `looked`: when the apps were last read. `read`: and that was after it landed.
// It is open for as long as its outcome is not final.
const open = (press) => !!press && (!press.ended || !!press.late);
const LANDS = 10 * MIN, ATTEMPT = 16 * MIN; // how long a press can take to land, and an attempt in all (memory-box-kvm.mjs)
const UNSEEN = 3 * MIN; // looks are a minute apart: a longer gap at the end, as on a Mac that slept, can hide a press that landed
const listed = (apps) => apps.map(({ app, pid, started }) => ({ app, pid, started }));
// The apps are read before an attempt and after it, never at the press itself.
const unknown = (press, ended = press.ended) => `it is not known whether ${press.landed ? `${ended.length > 1 ? 'they' : 'it'} ended before ` : ''}that press reached this Mac`;
const kvmPressed = (st, now) => !!st.kvm && now - Date.parse(st.kvm.at) < 24 * HOUR;

/** The events that the agent has yet to hear of: of each kind and app at most one message an hour. */
function owed(events, told, now) {
  return events.filter((e) => { if (e.unsure) return false; const t = told[e.key]; return !t || (e.at > t.upto && now - Date.parse(t.at) >= HOUR); });
}

const load = (state) => ({ boxes: [], events: [], paused: {}, marked: {}, ...readJson(fileOf(state), {}) });
// Whole or not at all: the check-in may be reading it.
const save = (state, st) => { const part = `${fileOf(state)}.part`; writeJson(part, st); fs.renameSync(part, fileOf(state)); };

// What the two looks share. Each forgets only its own events, or one could drop an event the other is still working on.
function begin({ state, st, deps, now, log, own }) {
  const told = readJson(toldOf(state), {}), from = deps.clock();
  st.events = st.events.filter((e) => !(own(e) && e.at <= told[e.key]?.upto));
  return {
    // Saved at once: what was done to this Mac is written down even if what follows fails.
    event: (key, line, times = (st.events.find((e) => e.key === key)?.times ?? 0) + 1) => {
      st.events = [...st.events.filter((e) => e.key !== key), { key, at: iso(now), line, times, ...(key.startsWith('woke ') ? { unsure: true } : {}) }];
      save(state, st); log(line);
    },
    end: () => {
      const then = now + deps.clock() - from; // a look can take minutes, and the message goes only now
      const tell = owed(st.events, told, then).length > 0 && !(then - Date.parse(st.tried) < RETRY);
      if (tell) st.tried = iso(then);
      save(state, st);
      return { tell };
    },
  };
}

/** One look at the apps and at the box, and whether there is something to tell. */
export async function look({ state, kvm = null, mac = null, deps = realDeps(), now = Date.now(), log = () => {}, st = load(state) }) {
  const seen = {}, apps = await lookAtApps({ state, deps, now, log, st, seen });
  return { tell: [apps, await lookAtBoxes({ state, kvm, mac, deps, now, log, st, seen: seen.boxes })].some((r) => r.tell) };
}

/** One look at the listed apps. One that is paused is told to carry on. */
async function lookAtApps({ state, deps, now, log, st, seen: out = {} }) {
  const { event, end } = begin({ state, st, deps, now, log, own: (e) => e.key.startsWith('woke ') });
  st.at = iso(now);

  // One that was not seen to run again is looked at until it was.
  const waiting = (app) => ['still', 'unread'].includes(st.paused[app]?.now), short = await deps.short() || Object.keys(st.paused).some(waiting);
  if (short) {
    const seen = await deps.look(LOOK), [first, second] = seen.apps;
    out.boxes = seen.boxes;
    const standing = (before, after) => after.filter((x) => {
      const m = st.marked[x.app], known = m?.started === x.started;
      if (known && m.turns !== x.turns) Object.assign(m, { turns: x.turns, since: iso(now) });
      // macOS may leave its mark on an app that runs again, which may then just be idle: only a long stand counts there.
      // A stopped app may take a last turn late, on a busy Mac well after it stopped: stopped both times is paused.
      const was = same(before, x);
      return !x.traced && ((was?.stopped && x.stopped) || (still(was, x) && (x.stopped || (x.mark && !(known && now - Date.parse(m.since) < IDLE)))));
    });
    const paused = standing(first, second);
    const markLeft = (x) => { if (x.mark) st.marked[x.app] = { started: x.started, turns: x.turns, since: iso(now) }; };
    for (const [app, p] of Object.entries(st.paused)) {
      if (!waiting(app) || paused.some((x) => x.app === app)) continue;
      const x = second.find((y) => y.app === app && y.started === p.started), e = st.events.find((y) => y.key === `woke ${app}`);
      p.now = x ? 'runs' : 'ended';
      if (x) markLeft(x);
      if (e) delete e.unsure;
      if (e) e.line = `${app} was found paused at ${hhmm(Date.parse(p.at))} while memory was short. Housesitter told it to carry on. ${x ? 'It runs again' : 'It has ended since'}.`; // or it would be told later as still paused
    }
    const fresh = [];
    const wake = (x) => {
      const was = st.paused[x.app], key = `woke ${x.app}`;
      if (waiting(x.app) && was.started === x.started) event(key, `${x.app} has stood still since ${hhmm(Date.parse(was.at))}, when it was found paused while memory was short. Housesitter keeps telling it to carry on.`, st.events.find((e) => e.key === key)?.times ?? 1);
      else {
        st.paused[x.app] = { started: x.started, at: iso(now), now: 'unread' };
        event(key, `At ${hhmm(now)} ${x.app} was found paused while memory was short. Housesitter told it to carry on.`);
        fresh.push(x);
      }
      deps.carryOn(x.pid);
    };
    paused.forEach(wake);
    const later = []; // paused while the others were watched: told now, and whether they run again is for the next look
    let left = paused, last = null;
    try {
      for (let i = 0; left.length && i < 3; i += 1) {
        const before = last;
        last = (await deps.look(3)).apps.at(-1);
        left = left.filter((x) => still(x, same(last, x)));
        if (i) for (const x of standing(before, last)) if (![...paused, ...later].some((y) => y.app === x.app)) { later.push(x); wake(x); }
      }
    } catch { last = null; }
    for (const x of paused) {
      const e = st.events.find((y) => y.key === `woke ${x.app}`), after = last && same(last, x);
      st.paused[x.app].now = !last ? 'unread' : left.includes(x) ? 'still' : after ? 'runs' : 'ended';
      if (st.paused[x.app].now === 'runs') markLeft(after);
      e.line += { unread: ' Whether it runs again could not be read.', still: ' It has not started again.', runs: ' It runs again.', ended: ' It has ended since.' }[st.paused[x.app].now];
      delete e.unsure;
    }
    for (const x of fresh) recordIncident(state, { at: iso(now), kind: 'memory', evidence: st.events.find((e) => e.key === `woke ${x.app}`).line });
  }
  return end();
}

/** One look at the login window's own boxes. The memory box is closed. `off`: the job is switched off, so it only sees an earlier press through. */
export async function lookAtBoxes({ state, kvm = null, mac = null, deps = realDeps(), now = Date.now(), log = () => {}, st = load(state), seen = null, off = false }) {
  if (off && !st.held && !open(st.kvm)) return { tell: false };
  const { event, end } = begin({ state, st, deps, now, log, own: (e) => !e.key.startsWith('woke ') && e.key !== 'table' && !processEvent(e) }), began = deps.clock();
  const time = () => now + deps.clock() - began;
  // Which of the apps that ran before a press through the KVM have ended. st.kvm.ended is missing for as long as that isn't known.
  const judge = (after) => {
    if (!after || !open(st.kvm)) return;
    st.kvm.looked = iso(time());
    if (st.kvm.landed) st.kvm.read = true;
    const known = st.kvm.ended ?? [], fresh = [...new Set(st.kvm.before.filter((x) => !same(after.apps.at(-1), x)).map((x) => x.app))].filter((app) => !known.includes(app));
    st.kvm.ended = [...known, ...fresh];
    if (!fresh.length) return;
    st.kvm.noticed = iso(now);
    if (st.kvm.told) { // or one message would say both that an app still ran and that it ended
      st.events = st.events.filter((e) => e.key !== 'closed');
      for (const k of ['closed', 'closedWith']) delete st[k];
    }
    const ended = st.events.some((e) => e.key === 'ended') ? st.kvm.ended : fresh; // an event not yet told is replaced, so its apps are named again
    event('ended', `${and(ended)} ended after Housesitter began to press the close button of macOS's memory box through the KVM at ${hhmm(Date.parse(st.kvm.at))}. That box ${after.boxes.includes(st.kvm.id) ? 'is still open, and Housesitter will not press it through the KVM again' : 'is gone'}. But ${unknown(st.kvm, ended)}. Please see whether ${ended.length > 1 ? 'they have' : 'it has'} to be started again.`);
    recordIncident(state, { at: iso(now), kind: 'memory', evidence: st.events.at(-1).line });
  };
  // Read too late to be put down to the press, or not at all.
  const unread = (after, seen) => {
    const press = st.kvm, lists = [seen, after?.boxes].filter(Boolean), missing = after ? [...new Set(press.before.filter((x) => !same(after.apps.at(-1), x)).map((x) => x.app))] : [];
    Object.assign(press, { unread: true, noticed: iso(now), gone: press.gone || lists.some((l) => !l.includes(press.id)) });
    event('unread', `Housesitter ${press.landed ? 'pressed' : 'may have pressed'} the close button of macOS's memory box through the KVM soon after ${hhmm(Date.parse(press.at))}, and what that did could not be read in time.${missing.length ? ` ${and(missing)} ${missing.length > 1 ? 'have' : 'has'} ended since, which can have another cause.` : ''}${press.gone ? ' That box is gone.' : lists.length ? ' That box is still open, and Housesitter will not press it through the KVM again.' : ''} Please see whether an app has to be started again.`);
    recordIncident(state, { at: iso(now), kind: 'memory', evidence: st.events.at(-1).line });
  };
  const closed = (doubt, viaKvm) => {
    st.closed = iso(now);
    const ran = viaKvm && !open(st.kvm) ? running(st.kvm.before) : null; // while it can still land, that could change
    st.closedWith = ran;
    if (viaKvm) st.kvm.told = true;
    event('closed', `At ${hhmm(now)} macOS's box "Your system has run out of application memory" was on the screen. ${doubt ? `It is gone, and Housesitter may have closed it: ${doubt}.` : 'Housesitter closed it.'}${viaKvm ? " It used the KVM's mouse." : ''}${ran ? ` ${ran}.` : ''}`);
    recordIncident(state, { at: iso(now), kind: 'memory', evidence: st.events.at(-1).line });
  };
  // Before anything else, and also with the box gone or the setting off: a button that is down makes a drag of every later move.
  const was = !!st.held, stuck = await deps.letGo(kvm).catch((e) => e.message);
  if (stuck) {
    if (!st.held) event('held', `The left mouse button of this Mac's KVM may be down, or go down late: ${stuck}. Housesitter's press on macOS's memory box is not over${kvm ? ', and Housesitter tells the KVM to let go at every look' : ''}. Until then a move of the pointer can drag. A press that arrives more than 10 minutes after it was sent is no longer watched for, and would keep the button down.`);
    st.held = { at: st.held?.at ?? iso(now), why: stuck, seen: iso(now) };
  } else if (stuck === null && st.held) { delete st.held; st.events = st.events.filter((e) => e.key !== 'held'); }
  // The outcome of a press that is not final: it can land after its own look, that look failed, or this job was started again meanwhile.
  let after = null;
  const press = st.kvm, notYet = !!stuck?.includes(NOT_YET), follows = open(press);
  if (follows) {
    // What an earlier look read was so before the press landed, so it is not the press's doing.
    if (notYet && press.seen) { press.before = press.seen.apps; if (!press.seen.boxes.includes(press.id)) press.gone = true; }
    if (was && stuck === null && now - Date.parse(press.at) < LANDS) press.landed = true; // it was on file, and too young to be given up
    if (stuck === null) await deps.pause(5 * SEC); // it may have landed only now, and an app takes a moment to end
    after = await deps.look(1).catch(() => null);
  }
  if (!off) seen ??= (await deps.look(0)).boxes;
  const inTime = follows && now < Date.parse(press.until);
  if (after && notYet) Object.assign(press, { late: true, looked: iso(time()), ended: press.ended ?? [], seen: { apps: listed(after.apps.at(-1)), boxes: after.boxes } });
  else if (follows && (after || !inTime)) {
    if (inTime) judge(after);
    else if (!press.ended || (!press.ended.length && (press.landed ? !press.read : Date.parse(press.until) - Date.parse(press.looked) > UNSEEN))) unread(after, seen);
    press.ended ??= [];
    if (stuck && inTime) press.late = true; else { delete press.late; delete press.seen; }
    const there = after?.boxes.includes(press.id) && (seen ?? after.boxes).includes(press.id);
    if (inTime && !there && !press.gone) {
      press.gone = true;
      seen = seen?.filter((id) => id !== press.id);
      st.boxes = st.boxes.filter((b) => b.id !== press.id);
      if (!press.ended.length) closed(`it had begun to press its close button at ${hhmm(Date.parse(press.at))}`, true);
    } else if (inTime && press.told && !open(press) && !press.ended.length) st.closedWith = running(press.before);
  }
  if (off) return end();
  st.events = st.events.filter((e) => !e.key.startsWith('box ') || seen.includes(Number(e.key.split(' ')[1])));
  const boxes = [];
  for (const id of seen) {
    const box = st.boxes.find((b) => b.id === id) ?? { id, since: iso(now) };
    if (box.said === true && box.memory) box.said = 'memory'; // as v0.6.255 and older wrote it
    // null is no answer: it is asked again, less often once the agent has heard of the box.
    if (!box.memory && box.said !== 'unknown' && !(box.said && now - Date.parse(box.asked) < RETRY)) {
      box.asked = iso(now);
      box.memory = await deps.memoryBox();
      if (box.said && box.memory === false) box.said = 'unknown';
    }
    if (box.memory && !(now - Date.parse(box.tried) < RETRY)) {
      box.tried = iso(now);
      const cleared = await deps.unmark().catch(() => false); // or macOS keeps the box while it counts an app as paused
      const from = deps.clock();
      let r, gone, pressed = false, lost = false, viaKvm = false, waits = false; // waits: macOS shows that the KVM's press has not arrived
      const throughKvm = async (before) => {
        const last = st.kvm;
        // On file before it starts, or a job that is started again would not wait, nor know that there may have been a press.
        st.kvm = { id, at: iso(now), until: iso(time() + ATTEMPT + LANDS), before: listed(before) };
        st.boxes = [...st.boxes.filter((b) => b.id !== id), box];
        save(state, st);
        const said = await deps.closeWithKvm(kvm, id).catch((e) => ({ why: `the KVM gave no answer: ${e.message}` }));
        if (said.no) {
          st.kvm = last;
          if (viaKvm) delete last.ended; // an earlier press of this look, judged again now
        } else { viaKvm = true; st.kvm.until = iso(time() + LANDS); st.kvm[said.why ? 'late' : 'landed'] = true; await deps.pause(5 * SEC); } // an app takes a moment to end
        return said;
      };
      // The login window can take a while to see that the mark is gone, and until then it ignores its close button (#1916).
      for (let left = cleared ? PRESSES : 1; left > 0; left -= 1) {
        r = await deps.close(id).catch((e) => ({ no: `it could not be looked at: ${e.message}` }));
        if (r === null && mac?.memory_dialog_close_via_kvm === true) {
          const before = (await deps.look(1).catch(() => null))?.apps.at(-1);
          r = lost ? { no: 'whether that press arrived is not known, so the KVM was not used' }
            : !kvm ? { no: 'this Mac has no KVM in the config' }
            : st.kvm?.id === id && st.kvm.ended?.length ? { no: `${and(st.kvm.ended)} ended after the last press through the KVM; no KVM input was sent` }
            : st.kvm?.id === id && st.kvm.unread ? { no: 'what the last press through the KVM did could not be read in time; no KVM input was sent' }
            : stuck !== null || open(st.kvm) ? { no: 'the last press through the KVM is not over; no KVM input was sent' }
            : !before ? { no: 'the apps could not be read first, so whether they still run after it could not be told; no KVM input was sent' }
              : await throughKvm(before);
        }
        // Looked at whatever came back: the press may have worked although its answer was lost.
        const then = r !== null && await deps.look(1).catch(() => null);
        gone = !!then && !then.boxes.includes(id);
        waits = viaKvm && !!r.why?.includes(NOT_YET);
        if (waits && then) Object.assign(st.kvm, { looked: iso(time()), ended: [], seen: { apps: listed(then.apps.at(-1)), boxes: then.boxes } });
        else if (viaKvm) judge(then);
        if (gone || (viaKvm && st.kvm.ended?.length !== 0) || r === null || r.no || r.why || deps.clock() - from >= MIN) break;
        if (r.lost) lost = true; else pressed = true;
        if (left > 1) await deps.pause(5 * SEC);
      }
      if (gone && waits && !pressed) continue; // whether that was the press, the next look tells
      if (gone && st.kvm?.id === id) st.kvm.gone = true;
      if (gone && r.no && !pressed && !lost) continue; // somebody else closed it
      if (r === null) box.why = 'Housesitter may not read the screen here (it takes the Accessibility permission)';
      else if (!gone && (pressed || lost) && r.no) box.why = `its close button ${pressed ? 'was' : 'may have been'} pressed, but it was not seen to go. It was not pressed again: ${r.no}`;
      else if (!gone) box.why = r.no || r.why || (r.lost ? 'the script that presses its close button gave no answer' : 'its close button was pressed, but it was not seen to go');
      if (!gone && !cleared) box.why += '. macOS also keeps it while it counts an app as paused, and what clears that is not on this Mac: housesitter fleet check-in --install adds it, with an administrator\'s password';
      if (gone) {
        if (viaKvm && st.kvm.ended.length) continue; // told as that
        closed(r.why ?? (r.no && !pressed ? 'the script that presses its close button gave no answer' : null), viaKvm);
        continue;
      }
    }
    // Without a reason yet, this job was started again during a try: the next try gives one.
    if (box.memory && box.said !== 'memory' && box.why && stuck !== undefined) {
      st.events = st.events.filter((e) => e.key !== `box ${id} unsure`);
      box.said = 'memory';
      event(`box ${id}`, `Since ${hhmm(Date.parse(box.since))} macOS's box "Your system has run out of application memory" is on the screen. Housesitter left it open: ${box.why}. ${kvm ? `See it with housesitter screenshot ${kvm} --out box.jpg, and close it with the round button at its top left: housesitter click ${kvm} <x> <y> --why "closing the memory box".` : 'Close it with the round button at its top left.'} Never press Force Quit in it.`);
    } else if (!box.memory && !box.said && now - Date.parse(box.since) >= UNKNOWN) {
      box.said = box.memory === null ? 'unsure' : 'unknown';
      // A key of its own, or the hourly limit would hold back what to do once it is known.
      event(`box ${id}${box.said === 'unsure' ? ' unsure' : ''}`, `Since ${hhmm(Date.parse(box.since))} a box of macOS's login window ${box.memory === null ? "is on the screen, and macOS's log has not yet answered whether it is the one about memory. Housesitter goes on asking" : "that Housesitter doesn't know is on the screen"}. It may be the Force Quit window, opened by a person, so it was left open.`);
    }
    boxes.push(box);
  }
  st.boxes = boxes;
  return end();
}

/** Adds one reading of the table to memory-table.jsonl, which keeps two days: `{ at, used, limit }`, or `{ at, unread: true }`. */
function noteTable(state, now, r) {
  const file = tableOf(state), from = now - KEEP;
  let lines = [];
  try { lines = fs.readFileSync(file, 'utf8').split('\n').filter((l) => { try { return Date.parse(JSON.parse(l).at) >= from; } catch { return false; } }); } catch { /* the first reading */ }
  lines.push(JSON.stringify(r ? { at: iso(now), used: r.used, limit: r.limit } : { at: iso(now), unread: true }));
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(`${file}.part`, `${lines.join('\n')}\n`);
  fs.renameSync(`${file}.part`, file);
}

/** One look at macOS's table of compressed memory: written down each time, and told once as it fills. */
export async function lookAtTable({ state, deps = realDeps(), now = Date.now(), log = () => {}, st = load(state) }) {
  const { event, end } = begin({ state, st, deps, now, log, own: (e) => e.key === 'table' });
  let r = null;
  try { r = await deps.table(); } catch (e) { log(`could not read the table of compressed memory: ${e.message}`); }
  if (!(r && Number.isInteger(r.used) && Number.isInteger(r.limit) && r.used >= 0 && r.limit > 0 && r.used <= r.limit)) r = null;
  noteTable(state, now, r);
  if (!r) return end(); // nothing is known, so what was said stands
  const share = r.used / r.limit, t = st.table ?? {};
  st.table = { ...t, at: iso(now), share };
  if (share < QUIET) delete st.table.said;
  else if (share >= SPEAK && !t.said) {
    st.table.said = iso(now);
    event('table', `At ${hhmm(now)} macOS's table of compressed memory was ${pct(share)} full (${r.used} of ${r.limit} segments). Near 98% macOS stops programs to free memory, and on 30 December 2026 a Mac restarted from a kernel panic with this table 99% full. Housesitter says this again only after it has fallen below ${pct(QUIET)}.`);
  }
  save(state, st);
  return end();
}

const processLine = (p, at) => `${p.name} (PID ${p.pid}) held ${p.gb.toFixed(1)} GB${Number.isFinite(p.compressedGb) ? ` (${p.compressedGb.toFixed(1)} GB of it compressed)` : ''} at ${at}. ${p.samples > 1 ? `Seen at or above ${SYSTEM_LARGE.toFixed(1)} GB in ${p.samples} samples from ${p.since} to ${at}` : `First observed at or above ${SYSTEM_LARGE.toFixed(1)} GB at ${at}`}; earlier size and onset unknown.`;

/** A read-only look in the existing minute watcher, independent of memory pressure and the login window. */
export async function lookAtProcesses({ state, deps = realDeps(), now = Date.now(), log = () => {}, st = load(state) }) {
  const { event, end } = begin({ state, st, deps, now, log, own: processEvent }), previous = st.processMemory;
  let processes;
  try {
    processes = await deps.processes();
    if (!Array.isArray(processes) || !processes.length || processes.some((p) => !Number.isInteger(p.pid) || p.pid <= 0 || !Number.isFinite(p.gb) || p.gb < 0 || typeof p.name !== 'string')) throw new Error('no complete per-program memory reading');
  } catch (e) {
    log(`could not read per-program memory: ${e.message}`);
    if (previous) st.processMemory = { ...previous, unreadAt: iso(now) };
    st.events = st.events.filter((e) => !processEvent(e));
    return end();
  }
  st.events = st.events.filter((e) => !processEvent(e));
  const at = iso(now), gap = now - Date.parse(previous?.at);
  const current = processes.filter((p) => p.name === 'fseventsd' && p.gb >= SYSTEM_LARGE).map((p) => {
    const before = !previous?.unreadAt && gap > 0 && gap <= SAMPLE_GAP && previous?.current.find((b) => b.pid === p.pid);
    return {
      pid: p.pid, name: p.name, gb: p.gb,
      ...(Number.isFinite(p.compressedGb) && p.compressedGb >= 0 && p.compressedGb <= p.gb ? { compressedGb: p.compressedGb } : {}),
      since: before?.since ?? at, samples: (before?.samples ?? 0) + 1,
    };
  });
  st.processMemory = { at, current };
  for (const p of current) event(`process memory ${p.pid}`, processLine(p, at), 1);
  return end();
}

/** Looks again and again. A look that fails is tried again at once; one that goes on failing, at the usual pace. */
export async function watch({ once, every = EVERY, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = console.error, turns = Infinity }) {
  for (let i = 0, fails = 0; i < turns; i += 1) {
    try { await once(); fails = 0; } catch (e) { fails += 1; log(`${iso(Date.now())} could not look at the memory: ${e.message}`); }
    await sleep(fails && fails <= FAILS ? AGAIN : every);
  }
}

/** Adds the job, or brings it up to date. One that is off on purpose stays off. */
export async function keepWatching({ node, program, state, install = installAgent, loaded = agentLoaded }) {
  const job = { label: WATCH, program: [node, program, '--watch', state], env: { PATH: '/usr/bin:/bin:/usr/sbin', HOME: os.homedir() }, keepAlive: true, interactive: true, logName: 'housesitter-memory.launchd.log' };
  const want = await install({ ...job, dry: true });
  if (want.held) return want;
  if (fs.existsSync(want.plist) && fs.readFileSync(want.plist, 'utf8') === want.text && await loaded(WATCH)) return { ok: true };
  return install(job);
}

/** Why the job `label` must not be unloaded yet, or null. `pids`: gives its processes. Only this one lets go of the KVM's mouse button. */
export const waitsFor = (label, pids, busy = unfinished) => (label === WATCH && busy(pids()) ? "its press through the KVM is not over" : null);

const ownKvm = (cfg) => { const own = macName(os.hostname(), cfg); return cfg.macs?.[own]?.kvm?.endpoints?.length ? own : null; };

/** Removes the job once neither of the jobs that add it is left. `keepers`: their labels. An unfinished press through the KVM is let go once more, or said. */
export async function stopWatching({ keepers, home = os.homedir(), uninstall = uninstallAgent, letGo = async () => letGoWithKvm(ownKvm(loadConfig())), say = console.error }) {
  if (keepers.some((label) => fs.existsSync(agentPath(label, home))) || !fs.existsSync(agentPath(WATCH, home))) return null;
  const r = await uninstall({ label: WATCH });
  const why = await letGo().catch((e) => e.message);
  if (why !== null) say(`The left mouse button of this Mac's KVM may be down, or go down late: ${why}. The job that lets it go is removed. If the pointer drags, one click through the KVM lets go of the button.`);
  return r;
}

/** Starts the process that measures the memory and sends the message. */
export function startTelling({ state, agent, name }) {
  spawn(process.execPath, [PROGRAM, state, agent || '', name], { detached: true, stdio: 'ignore' }).unref();
}

/** Tells the agent what it has yet to hear. A message that is not accepted is sent again at a later look. */
export async function tellAgent({ state, name, tell, users = realDeps().users, now = Date.now() }) {
  const told = readJson(toldOf(state), {}), st = readJson(fileOf(state), {}), due = owed(st.events ?? [], told, now);
  if (!due.length) return;
  const most = await users().catch(() => []);
  const { ok } = await tell([`Memory on ${name}:`, ...due.map((e) => `- ${e.line}${e.times > 1 ? ` (The latest of ${e.times} times.)` : ''}`),
    // A press through the KVM can land where the box no longer is, so after one that is more than Housesitter knows.
    ...(kvmPressed(st, now) ? [] : ['Housesitter quit no app.']),
    `Most memory now: ${most.length ? most.map((u) => `${u.name} ${u.gb.toFixed(1)} GB`).join(', ') : 'unavailable; per-program usage could not be read'}.`,
    ...(due.some((e) => processEvent(e)) ? ['The 1.0 GB reporting floor is provisional, not a measured usual size. This does not identify what caused swap growth. Restart safety is untested; this report takes no action.'] : []),
    ...(due.some((e) => e.key !== 'table' && !processEvent(e)) ? ["The numbers in macOS's memory box count everything started from the same place, not just the named app. The same group total can appear beside several apps, and a named app may use very little itself. Go by \"Most memory now\" for per-program usage, not the box's figures."] : []),
    'Please find out what fills the memory and put that right. Keep every app and chat that has work in it open.'].join('\n'));
  if (ok) writeJson(toldOf(state), { ...told, ...Object.fromEntries(due.map((e) => [e.key, { at: iso(now), upto: e.at }])) });
}

/** What this Mac's page says of it: for an hour after something was put right, or while something still is wrong. */
export async function memoryProblems(state, now = Date.now(), users = realDeps().users) {
  let st = readJson(fileOf(state), {});
  const recent = (t) => now - Date.parse(t) < HOUR, out = [], shown = [];
  const told = (list) => { const t = readJson(toldOf(state), {}); return [...out, list.every(([key, at]) => t[key]?.upto >= at) ? 'its agent has been asked to find out why' : 'its agent has not been told of this yet']; };
  const processes = () => {
    const p = st.processMemory;
    if (!recent(p?.at)) return;
    for (const x of p.current) { out.push(processLine(x, p.at)); shown.push([`process memory ${x.pid}`, x.since]); }
    if (p.current.length) {
      if (p.unreadAt) out.push(`per-program memory could not be read at ${p.unreadAt}; the sizes above are the last reading`);
      out.push('the 1.0 GB reporting floor is provisional, not a measured usual size; swap growth is not attributed; restart safety is untested and this report takes no action');
    }
  };
  const button = () => { if (st.held) { out.push(`its KVM's left mouse button may be down, or go down late: ${st.held.why}`); shown.push(['held', st.held.at]); } };
  // A job that is switched off looks at nothing but this.
  if (!recent(st.at) && recent(st.held?.seen)) { button(); return told(shown); }
  if (!recent(st.at)) { processes(); return out.length ? told(shown) : []; }
  const before = (st.boxes ?? []).filter((b) => b.memory), filling = (s) => !!s.table?.said && recent(s.table.at);
  let most = [];
  if (before.length || filling(st)) {
    most = await users(3000).catch(() => []);
    st = readJson(fileOf(state), {}); // The watcher may have closed or replaced the box during the reading.
    if (!recent(st.at)) return [];
  }
  const mostNow = (list) => list.length ? `most memory now: ${list.slice(0, 5).map((u) => `${u.name.length > 32 ? `${u.name.slice(0, 29)}...` : u.name} ${u.gb.toFixed(1)} GB`).join(', ')}` : 'per-program memory usage could not be read';
  const apps = Object.entries(st.paused ?? {}).filter(([, p]) => recent(p.at) || ['still', 'unread'].includes(p.now)), of = (what) => apps.filter(([, p]) => p.now === what).map(([app]) => app);
  if (apps.length) {
    const stuck = of('still'), unread = of('unread'), first = apps.map(([, p]) => p.at).sort()[0];
    out.push([`it ran short of memory at ${hhmm(Date.parse(first))}, and ${and(apps.map(([app]) => app))} ${apps.length > 1 ? 'were' : 'was'} found paused`,
      ...(stuck.length ? [`${and(stuck)} ${stuck.length > 1 ? 'have' : 'has'} not started again`] : []),
      ...(unread.length ? [`${and(unread)} ${unread.length > 1 ? 'were' : 'was'} told to carry on, and not yet seen to`] : []),
      ...(!stuck.length && !unread.length ? [`${apps.length > 1 ? 'they were' : 'it was'} told to carry on`] : [])].join('; '));
    shown.push(...apps.map(([app, p]) => [`woke ${app}`, p.at]));
  }
  const up = (st.boxes ?? []).filter((b) => b.memory);
  if (up.length) {
    out.push("macOS's box saying that memory ran out is open on its screen");
    const current = up.some((b) => before.some((was) => was.id === b.id && was.since === b.since));
    out.push(current ? mostNow(most) : 'per-program memory usage could not be read');
    shown.push(...up.map((b) => [`box ${b.id}`, b.since]));
  }
  button();
  if (st.kvm?.ended?.length && recent(st.kvm.noticed)) { out.push(`${and(st.kvm.ended)} ended after Housesitter began to press the close button of macOS's memory box through the KVM at ${hhmm(Date.parse(st.kvm.at))}, and ${unknown(st.kvm)}`); shown.push(['ended', st.kvm.noticed]); }
  if (st.kvm?.unread && recent(st.kvm.noticed)) { out.push(`Housesitter ${st.kvm.landed ? 'pressed' : 'may have pressed'} the close button of macOS's memory box through the KVM soon after ${hhmm(Date.parse(st.kvm.at))}, and what that did could not be read in time`); shown.push(['unread', st.kvm.noticed]); }
  if (recent(st.kvm?.at) && open(st.kvm) && !st.kvm.ended?.length) out.push(`Housesitter began to press the close button of macOS's memory box through the KVM at ${hhmm(Date.parse(st.kvm.at))}, and whether the apps still run is not known yet`);
  if (recent(st.closed) && !out.length) { out.push(`it ran out of memory at ${hhmm(Date.parse(st.closed))}; ${st.closedWith ?? (kvmPressed(st, now) ? "macOS's box about it is gone" : 'no app was quit')}`); shown.push(['closed', st.closed]); }
  if (filling(st)) {
    out.push(`its compressed memory is ${pct(st.table.share)} full (at ${hhmm(Date.parse(st.table.at))}); when it is full, macOS stops programs and the Mac can restart`);
    if (!up.length) out.push(mostNow(most));
    shown.push(['table', st.table.said]);
  }
  processes();
  if (!out.length) return out;
  return told(shown);
}

/** The programs that use the most memory, from `top`, whose number counts what was moved to disk too. */
export function memoryUsers(top) {
  const by = new Map();
  for (const p of memoryProcesses(top)) by.set(p.name, (by.get(p.name) ?? 0) + p.gb);
  return [...by].map(([name, gb]) => ({ name, gb })).filter((u) => u.gb >= 0.1).sort((a, b) => b.gb - a.gb).slice(0, 5);
}

/** Both the old MEM-only output and MEM/CMPRS output use the same per-process figures. CMPRS is part of MEM. */
export function memoryProcesses(top) {
  const out = [], unit = { B: 2 ** -30, K: 2 ** -20, M: 2 ** -10, G: 1, T: 1024 };
  const amount = (text) => { const m = /^([\d.]+)([BKMGT])[+-]?$/.exec(text); return m ? Number(m[1]) * unit[m[2]] : text === '0' ? 0 : NaN; };
  const compressed = /^\s*PID\s+MEM\s+CMPRS\s+COMMAND\s*$/m.test(top);
  for (const l of top.split('\n')) {
    const m = (compressed ? /^\s*(\d+)\s+(\S+)\s+(\S+)\s+(.+?)\s*$/ : /^\s*(\d+)\s+(\S+)\s+(.+?)\s*$/).exec(l);
    if (!m) continue;
    const gb = amount(m[2]), cmprs = compressed ? amount(m[3]) : NaN;
    if (Number.isFinite(gb)) out.push({ pid: Number(m[1]), name: m[compressed ? 4 : 3], gb, ...(Number.isFinite(cmprs) && cmprs >= 0 && cmprs <= gb ? { compressedGb: cmprs } : {}) });
  }
  return out;
}

// Two readings of the listed apps, `seconds` apart, and the login window's own boxes. The lock screen is the login window's too,
// on layers far above these.
const LOOKING = `ObjC.import("AppKit"); ObjC.import("CoreGraphics"); ObjC.bindFunction("proc_pidinfo", ["int", ["int", "int", "unsigned long long", "void *", "int"]]);
function run([seconds, ...names]) {
  const read = () => { const out = [], all = $.NSWorkspace.sharedWorkspace.runningApplications;
    for (let i = 0; i < all.count; i++) { const p = all.objectAtIndex(i), app = String(ObjC.unwrap(p.bundleURL.lastPathComponent)).replace(/\\.app$/, ""), d = $.NSMutableData.dataWithLength(232);
      if (names.includes(app) && $.proc_pidinfo(p.processIdentifier, 2, 0, d.mutableBytes, 232) === 232) out.push([app, p.processIdentifier, ObjC.unwrap(d.base64EncodedStringWithOptions(0))]); }
    return out; };
  const apps = Number(seconds) ? [read()] : []; if (apps.length) { delay(Number(seconds)); apps.push(read()); }
  const boxes = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(17, 0))).filter((w) => w.kCGWindowOwnerName === "loginwindow" && w.kCGWindowLayer > 0 && w.kCGWindowLayer < 1000).map((w) => w.kCGWindowNumber);
  return JSON.stringify({ apps, boxes });
}`;

// Closes the box by its own close button, and only where its words are the memory box's: a person may have opened the Force
// Quit window, which looks the same. In another language than English it stays, and the agent hears of it.
const CLOSE = `${SCREEN}function run([id]) {
  if (!$.AXIsProcessTrusted()) return "null";
  const w = [...(pids.loginwindow || [])].flatMap((p) => windows(p)).find((x) => idOf(x) === Number(id));
  if (!w) return JSON.stringify({ no: "it could not be found among the windows" });
  if (!texts(w, 0).some((t) => /run out of application memory/i.test(t || ""))) return JSON.stringify({ no: "its words are not the ones Housesitter knows" });
  const b = get(w, "AXCloseButton");
  if (!b) return JSON.stringify({ no: "it has no close button" });
  const e = $.AXUIElementPerformAction(b, $("AXPress"));
  return JSON.stringify(e === 0 ? {} : { no: "pressing its close button gave the error " + e });
}`;

export function realDeps() {
  const must = async (what, ...cmd) => { const r = await run(...cmd); if (r.code !== 0) throw new Error(`${what} failed: ${String(r.stderr || r.code).trim().slice(0, 200)}`); return String(r.stdout); };
  const top = (timeoutMs) => must('top', '/usr/bin/top', ['-l', '1', '-stats', 'pid,mem,cmprs,command'], { timeoutMs });
  return {
    // Some Macs are at 2 all day, so this says when to look and is never told by itself.
    short: async () => Number(await must('reading the memory level', '/usr/sbin/sysctl', ['-n', 'kern.memorystatus_vm_pressure_level'], { timeoutMs: 10000 })) >= 2,
    look: async (seconds) => {
      const r = JSON.parse(await must('looking at the apps', '/usr/bin/osascript', ['-l', 'JavaScript', '-e', LOOKING, String(seconds), ...APPS], { timeoutMs: 30000 + seconds * SEC }));
      return { boxes: r.boxes, apps: r.apps.map((list) => list.map(([app, pid, b]) => ({ app, pid, ...reading(b) }))) };
    },
    carryOn: (pid) => { try { process.kill(pid, 'SIGCONT'); } catch { /* it has just ended */ } },
    // While the box is open, macOS notes a memory sample in its log every 2 seconds, in every language.
    // On a busy Mac the search has taken 29 seconds. One that fails or runs out of time is no answer (null).
    memoryBox: async () => {
      const r = await run('/usr/bin/log', ['show', '--last', '15s', '--style', 'compact', '--predicate', 'process == "loginwindow" AND subsystem == "com.apple.loginwindow.logging" AND eventMessage CONTAINS "LowMemoryPanel doLowMemorySample"'], { timeoutMs: 120000 });
      return r.stdout?.includes('[LowMemoryPanel') || (r.code === 0 ? false : null);
    },
    close: async (id) => {
      let lost = false;
      const r = await onScreen(CLOSE, [String(id)], () => { lost = true; }, 60000); // starting a script alone has taken 9 seconds on a busy Mac
      return r ?? (lost ? { lost } : null);
    },
    closeWithKvm,
    letGo: letGoWithKvm,
    unmark: () => clearMarks(),
    clock: () => Date.now(),
    pause: (ms) => new Promise((r) => setTimeout(r, ms)),
    users: async (timeoutMs = 120000) => memoryUsers(await top(timeoutMs)),
    processes: async () => memoryProcesses(await top(10000)),
    // Segments in use and the most there can be. Neither needs root.
    table: async () => {
      const [used, limit] = (await must('reading the table of compressed memory', '/usr/sbin/sysctl', ['-n', 'vm.compressor.segment.total', 'vm.compressor.segment.limit'], { timeoutMs: 10000 })).trim().split(/\s+/).map(Number);
      return { used, limit };
    },
  };
}

// The settings are read at every look, so a change counts without a restart. Both looks share what is known in `st`.
export async function watchThisMac(state, { config = loadConfig, deps = realDeps(), tell: send = startTelling, ...pace } = {}) {
  const st = load(state), log = (l) => console.error(`${iso(Date.now())} ${l}`);
  let off = false;
  const once = (what) => async () => {
    const cfg = config(), own = macName(os.hostname(), cfg), was = off;
    off = !!cfg.launchd_disabled?.includes?.(WATCH);
    if (off && !was) log(`${WATCH} is off on purpose (launchd_disabled), so it does nothing but finish an earlier press through the KVM`);
    if (off && what !== lookAtBoxes) return;
    const { tell } = await what({ state, st, now: Date.now(), deps, log, off, mac: cfg.macs?.[own], kvm: ownKvm(cfg) });
    if (tell) send({ state, agent: cfg.fleet?.tell || cfg.agent, name: cfg.fleet?.name || os.hostname().replace(/\.local$/, '') });
  };
  await Promise.all([watch({ ...pace, once: once(lookAtApps) }), watch({ ...pace, once: once(lookAtBoxes), every: MIN }), watch({ ...pace, once: once(lookAtTable), every: MIN }), watch({ ...pace, once: once(lookAtProcesses), every: MIN })]);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === PROGRAM) {
  const [state, agent, name] = process.argv.slice(2);
  if (state === '--watch') await watchThisMac(agent);
  else await tellAgent({ state, name, tell: realTell({ state, agent: agent || undefined, notice: null }) });
}
