// When memory runs out, macOS pauses the largest apps, waits for a person and says so in a box. On a Mac nobody sits at,
// messages then stop. The check-in calls this every minute, or the heartbeat where there is no check-in. It tells a paused app
// to carry on, closes that box and tells the agent, who decides what to do about the memory. Nothing here quits an app.
//
// `ps` does not show macOS's own pause. A paused app gets no turn on any processor, so its count of turns stands still, and an
// app from this list that runs has many turns in a second.
import path from 'node:path';
import { hhmm, iso, readJson, recordIncident, run, writeJson } from './recovery.mjs';
import { onScreen, SCREEN } from './prompts.mjs';

export const APPS = ['Orca', 'BlueBubbles', 'Messages', 'GitHub Copilot'];
const SEC = 1000, MIN = 60 * SEC, HOUR = 60 * MIN;
const BETWEEN = 20 * SEC, LOOK = 8, UNKNOWN = 5 * MIN, RETRY = 5 * MIN;
const fileOf = (state) => path.join(state, 'memory.json');
const and = (names) => names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;

/** What macOS says of one process (proc_pidinfo, PROC_PIDTASKALLINFO): when it started, how many turns it had, and whether a debugger holds it. */
export function reading(base64) {
  const b = Buffer.from(base64, 'base64');
  return b.length < 232 ? null : { traced: !!(b.readUInt32LE(0) & 2), started: `${b.readBigUInt64LE(120)}.${b.readBigUInt64LE(128)}`, turns: b.readInt32LE(216) };
}

const still = (a, b) => !!a && !!b && a.pid === b.pid && a.started === b.started && a.turns === b.turns && !b.traced;
const same = (list, app) => list.find((x) => x.app === app.app && x.pid === app.pid);

/** Tells each paused app to carry on. One that a debugger holds is left alone. */
async function wake(first, second, deps) {
  let paused = second.filter((x) => still(same(first, x), x));
  if (!paused.length) return { woke: [], stuck: [] };
  // Once more, so that a busy moment is not taken for a pause.
  const third = (await deps.look(LOOK)).apps.at(-1);
  paused = paused.map((x) => same(third, x)).filter((x) => x && still(same(second, x), x));
  if (!paused.length) return { woke: [], stuck: [] };
  for (const x of paused) deps.carryOn(x.pid);
  let left = paused;
  for (let i = 0; left.length && i < 3; i += 1) {
    const now = (await deps.look(3)).apps.at(-1);
    left = left.filter((x) => still(x, same(now, x)));
  }
  return { woke: paused.filter((x) => !left.includes(x)).map((x) => x.app), stuck: left.map((x) => x.app) };
}

/** One look. Every thing it finds is told once, and the same kind of thing at most once an hour. */
export async function look({ state, name, kvm = null, deps = realDeps(), tell, now = Date.now(), log = () => {} }) {
  const was = readJson(fileOf(state), {}), at = Date.parse(was.at);
  if (at <= now && now - at < BETWEEN) return { action: 'just-looked' };
  const st = { boxes: [], owe: [], told: {}, stuck: [], ...was, at: iso(now) };
  writeJson(fileOf(state), st);
  const event = (kind, line) => {
    st.owe = [...st.owe, { kind, line }].slice(-10);
    log(line);
    recordIncident(state, { at: iso(now), kind: 'memory', evidence: line });
  };

  const short = await deps.short();
  const seen = await deps.look(short ? LOOK : 0);
  if (short) {
    const { woke, stuck } = await wake(seen.apps[0], seen.apps.at(-1), deps);
    if (woke.length) {
      st.woke = { at: iso(now), apps: woke };
      event('woke', `At ${hhmm(now)} macOS had paused ${and(woke)} because memory ran out. Housesitter told ${woke.length > 1 ? 'them' : 'it'} to carry on, and ${woke.length > 1 ? 'they run' : 'it runs'} again.`);
    }
    const again = stuck.filter((a) => st.stuck.includes(a)); // twice in a row, as an app may just have had nothing to do
    if (again.length) event('stuck', `At ${hhmm(now)} ${and(again)} stood still while memory was short, and did not carry on when told to.`);
    st.stuck = stuck;
  } else st.stuck = [];

  const boxes = [];
  for (const id of seen.boxes) {
    const box = st.boxes.find((b) => b.id === id) ?? { id, since: iso(now) };
    if (!box.memory && !box.said) box.memory = await deps.memoryBox();
    if (box.memory && !(now - Date.parse(box.tried) < RETRY)) {
      box.tried = iso(now);
      const r = await deps.close(id);
      if (r === null) box.why = 'Housesitter may not read the screen here (it takes the Accessibility permission)';
      else if (r.no) box.why = r.no;
      else if ((await deps.look(1)).boxes.includes(id)) box.why = 'its close button was pressed, but it stayed';
      else {
        st.closed = iso(now);
        event('box', `At ${hhmm(now)} macOS's box "Your system has run out of application memory" was on the screen. Housesitter closed it.`);
        continue;
      }
    }
    if (box.memory && !box.said) {
      box.said = true;
      event('box', `Since ${hhmm(Date.parse(box.since))} macOS's box "Your system has run out of application memory" is on the screen. Housesitter left it open: ${box.why}. ${kvm ? `See it with housesitter screenshot ${kvm} --out box.jpg, and close it with the round button at its top left: housesitter click ${kvm} <x> <y> --why "closing the memory box".` : 'Close it with the round button at its top left.'} Never press Force Quit in it.`);
    } else if (!box.memory && !box.said && now - Date.parse(box.since) >= UNKNOWN) {
      box.said = true;
      event('unknown', `Since ${hhmm(Date.parse(box.since))} a box of macOS's login window that Housesitter doesn't know is on the screen. It may be the Force Quit window, opened by a person, so it was left open.`);
    }
    boxes.push(box);
  }
  st.boxes = boxes;

  const due = st.owe.filter((o) => !(now - Date.parse(st.told[o.kind]) < HOUR));
  if (due.length && !(now - Date.parse(st.tried) < RETRY)) {
    writeJson(fileOf(state), st); // the message can take a minute, and the page need not wait for it
    st.tried = iso(now);
    const users = await deps.users().catch(() => []);
    const { ok } = await tell([`Memory on ${name}:`, ...due.map((o) => `- ${o.line}`), 'No app was quit.',
      ...(users.length ? [`Most memory now: ${users.map((u) => `${u.name} ${u.gb.toFixed(1)} GB`).join(', ')}.`] : []),
      'Please find out what fills the memory and put that right. Keep every app and chat that has work in it open.'].join('\n'));
    if (ok) {
      for (const o of due) st.told[o.kind] = iso(now);
      st.owe = st.owe.filter((o) => !due.includes(o));
      delete st.tried;
    }
  }
  writeJson(fileOf(state), st);
  return { action: 'looked', short, boxes: boxes.length };
}

/** What this Mac's page says of it: for an hour after something was put right, or while the box is open. */
export function memoryProblems(state, now = Date.now()) {
  const st = readJson(fileOf(state), {}), recent = (t) => now - Date.parse(t) < HOUR;
  if (!recent(st.at)) return [];
  const out = [];
  if (recent(st.woke?.at)) out.push(`it ran out of memory at ${hhmm(Date.parse(st.woke.at))} and macOS paused ${and(st.woke.apps)}; ${st.woke.apps.length > 1 ? 'they run' : 'it runs'} again`);
  if (st.boxes?.some((b) => b.memory)) out.push("macOS's box saying that memory ran out is open on its screen");
  else if (recent(st.closed) && !out.length) out.push(`it ran out of memory at ${hhmm(Date.parse(st.closed))}; no app was quit`);
  return out;
}

/** The programs that use the most memory, from `top`, whose number counts what was moved to disk too. */
export function memoryUsers(top) {
  const by = new Map(), unit = { B: 2 ** -30, K: 2 ** -20, M: 2 ** -10, G: 1, T: 1024 };
  for (const l of top.split('\n')) {
    const m = /^\s*\d+\s+([\d.]+)([BKMGT])[+-]?\s+(.+?)\s*$/.exec(l);
    if (m) by.set(m[3], (by.get(m[3]) ?? 0) + Number(m[1]) * unit[m[2]]);
  }
  return [...by].map(([name, gb]) => ({ name, gb })).filter((u) => u.gb >= 0.1).sort((a, b) => b.gb - a.gb).slice(0, 5);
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
  return {
    // Some Macs are at 2 all day, so this says when to look and is never told by itself.
    short: async () => Number(await must('reading the memory level', '/usr/sbin/sysctl', ['-n', 'kern.memorystatus_vm_pressure_level'], { timeoutMs: 10000 })) >= 2,
    look: async (seconds) => {
      const r = JSON.parse(await must('looking at the apps', '/usr/bin/osascript', ['-l', 'JavaScript', '-e', LOOKING, String(seconds), ...APPS], { timeoutMs: 30000 + seconds * SEC }));
      return { boxes: r.boxes, apps: r.apps.map((list) => list.map(([app, pid, b]) => ({ app, pid, ...reading(b) }))) };
    },
    carryOn: (pid) => { try { process.kill(pid, 'SIGCONT'); } catch { /* it has just ended */ } },
    // While the box is open, macOS notes a memory sample in its log every 2 seconds, in every language.
    memoryBox: async () => (await run('/usr/bin/log', ['show', '--last', '15s', '--style', 'compact', '--predicate', 'process == "loginwindow" AND subsystem == "com.apple.loginwindow.logging" AND eventMessage CONTAINS "LowMemoryPanel doLowMemorySample"'], { timeoutMs: 30000 })).stdout?.includes('[LowMemoryPanel') === true,
    close: (id) => onScreen(CLOSE, [String(id)], () => {}),
    users: async () => memoryUsers(await must('top', '/usr/bin/top', ['-l', '1', '-stats', 'pid,mem,command'], { timeoutMs: 120000 })),
  };
}
