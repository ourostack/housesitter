// A stand-in for the agent, for no-kvm-prompt.test.mjs: a recipient of the housesitter-prompt/1 protocol. One process reads the
// prompt with the command the notice names, decides, presses and looks again. What it has besides the notice is what an
// authorized recipient has: the housesitter command on PATH, and Accessibility access, which it presses the button with. It
// follows fixed rules, so it shows that a turn can do all this without a KVM, not that a model would decide well.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { SCREEN } from '../../src/prompts.mjs';

// Everything the box may say, its title too: anything more could change what closing it does.
const HARMLESS = ['Made-up demo', 'This made-up demo is finished. Closing this box does nothing else.'];
const PRESS = `${SCREEN}const buttons = (el, depth) => [...(ObjC.unwrap(get(el, "AXRole")) === "AXButton" ? [el] : []), ...(depth < 8 ? list(el, "AXChildren").flatMap((c) => buttons(c, depth + 1)) : [])];
function run([id, words]) {
  const w = [...(pids.UserNotificationCenter || [])].flatMap((p) => windows(p)).find((x) => idOf(x) === Number(id));
  if (!w) return "its window could not be found";
  const all = buttons(w, 0);
  if (JSON.stringify(texts(w, 0).filter(Boolean)) !== words) return "its words have changed";
  if (all.length !== 1 || ObjC.unwrap(get(all[0], "AXTitle")) !== "Close") return "it has more than a Close button";
  const e = $.AXUIElementPerformAction(all[0], $("AXPress"));
  return e === 0 ? "" : "pressing Close gave the error " + e;
}`;

const [dir, turn] = process.argv.slice(2);
const read = (message) => {
  const named = /^1\. .*\bhousesitter ([a-z -]+) reads the prompt labels/m.exec(message);
  if (!named) throw new Error('the notice names no way to read the prompt');
  const { prompts } = JSON.parse(execFileSync('housesitter', named[1].split(' '), { encoding: 'utf8', timeout: 120000 }));
  if (prompts.windows_failed) throw new Error(prompts.windows_failed.why);
  return prompts.up.filter((w) => w.owner === 'UserNotificationCenter');
};

async function takeTurn({ inbound_key: key, message }) {
  const did = { pid: process.pid, key, message, action: 'left open' };
  try {
    const up = read(message);
    did.read = up.map((w) => w.words);
    if (up.length !== 1) did.why = `${up.length} prompts are open, so which one this is about is not clear`;
    else if (!up[0].words.length) did.why = 'its words could not be read';
    else if (JSON.stringify(up[0].words) !== JSON.stringify(HARMLESS)) did.why = 'what it says does not make clear that answering is harmless';
    else {
      did.why = execFileSync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', PRESS, String(up[0].id), JSON.stringify(up[0].words)], { encoding: 'utf8', timeout: 20000 }).trim();
      if (!did.why) did.action = 'closed';
      await new Promise((ok) => { setTimeout(ok, 1000); });
    }
    did.after = read(message).map((w) => w.words);
  } catch (e) { did.why = `failed: ${e.message}`; }
  const file = path.join(dir, 'turn.json');
  fs.writeFileSync(`${file}.new`, JSON.stringify(did));
  fs.renameSync(`${file}.new`, file);
}

const request = JSON.parse(fs.readFileSync(0, 'utf8'));
if (turn) await takeTurn(request);
else if (request.kind === 'capabilities') console.log(JSON.stringify({ protocol: request.protocol, authorized: true, can_act: true, idempotent: true }));
else {
  fs.appendFileSync(path.join(dir, 'deliveries'), `${request.inbound_key}\n`);
  // Taking the notice is quick; the turn it starts can last longer than a sender waits.
  let first = true;
  try { fs.writeFileSync(path.join(dir, 'journal'), request.inbound_key, { flag: 'wx' }); } catch (e) { if (e.code !== 'EEXIST') throw e; first = false; }
  if (first) {
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), dir, 'turn'], { detached: true, stdio: ['pipe', 'ignore', 'inherit'] });
    child.stdin.end(JSON.stringify(request));
    await new Promise((ok) => { child.stdin.once('finish', ok); });
    child.unref();
  }
  console.log(JSON.stringify({ protocol: request.protocol, inbound_key: request.inbound_key, accepted: true }));
}
