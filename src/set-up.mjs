// `housesitter set-up <mac>`: a new Mac from its first setup screen to a desktop, through its KVM, with no agent choosing
// what to click. It reads the picture with macOS's own Vision, finds the screen by its heading in setup-screens.json (the
// same list the set-up-a-mac skill follows), does what that screen's line says, and looks again. It keeps nothing between
// runs: what is on the screen says where it is, so it can be run again from any point. A screen that isn't in the list, or
// one that doesn't move on, stops it with the picture and the text, and nothing is clicked there.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { classifyScreen } from './screen.mjs';
import { Refusal } from './hands.mjs';

export const SCREENS = JSON.parse(fs.readFileSync(new URL('../plugins/housesitter/skills/set-up-a-mac/setup-screens.json', import.meta.url), 'utf8')).screens;

// What Vision reads: the whole picture, then closer: Setup Assistant's window, the menu bar's
// app and the welcome screen's button.
export const PARTS = [[0, 0, 1, 1], [0.25, 0.2, 0.5, 0.6], [0, 0, 0.3, 0.1], [0.35, 0.8, 0.3, 0.2]];
const MENU_BAR = 0.03;
const BUTTONS = 0.65;      // a pane's own buttons are below this, and one can carry another screen's name (Accessibility)
const TRIES = 3;           // how often one screen is acted on before it counts as stuck
const SETTLE_MS = 30000;   // a screen that hasn't changed, or isn't known yet, gets this long unless its line says more
const CONTINUE = [0.6235, 0.682]; // where every pane has it, for when it is there but can't be read (grey, or under the pointer)
const PANE = 0.43;         // a pane's heading starts left of this, a dialog's right of it
const FIELD = 0.012;       // how far a typed line's middle can be from its field's: half the way to the next field
const BOX = 0.004;         // from the heading's left edge to the middle of a tick box
const TICKED = 0.05;       // how much of the space before a line is blue when a ticked box is there (seen: 0.12, and 0)
const SWITCHED_ON = 0.2;   // how much of a switch is blue when it is on (seen: 0.4)
const VOICEOVER_KEY = 'cmd+f5';

const plain = (s) => String(s).toLowerCase().replace(/[^\p{L}\p{N}→]+/gu, '');

function distance(a, b) {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(next[j - 1] + 1, row[j] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length];
}

// The line that says `text`: the same words, or with a letter in four misread ("Cont nuc" for Continue), never a line that
// only contains them.
export function find(lines, text, { exact = false } = {}) {
  const want = plain(text);
  const near = lines.map((l) => ({ l, off: distance(plain(l.text), want) })).filter(({ off }) => off <= (exact ? 0 : want.length / 4)).sort((a, b) => a.off - b.off);
  return near[0]?.l || null;
}

export function where(lines, screens = SCREENS) {
  // A desktop first: a window there can carry a setup screen's name (Accessibility, in System Settings).
  const menu = lines.filter((l) => l.y < MENU_BAR).map((l) => l.text).join(' ');
  if (classifyScreen(menu).kind === 'desktop') return { desktop: true };
  const above = lines.filter((l) => l.y < BUTTONS);
  for (const s of screens) {
    const heading = find(above, s.heading);
    if (heading) return { screen: s, heading };
  }
  if (!lines.length) return { blank: true };
  return {};
}

// VoiceOver writes what it says in a panel at the bottom left, where Setup Assistant itself writes nothing.
const voiceOver = (lines) => lines.some((l) => l.y > 0.8 && l.x < 0.25 && /voiceover|heading|button|you are currently/i.test(l.text));

const said = (step) => {
  const [verb, what] = Object.entries(step)[0];
  return verb === 'off' ? `turn off ${what}` : verb === 'type' ? `type the ${what.replace('_', ' ')}` : verb === 'secret' ? `have the KVM type the sealed ${what} password` : `${verb} ${what}${step.times ? ` ×${step.times}` : ''}`;
};

/**
 * look() -> { lines, frame, file, width, height, blueAt([x, y]) }; hands is a driver (src/hands.mjs) in that picture's pixels;
 * typeSecret(name, prompt, frame) has the sitter type its sealed copy, and returns why not if it didn't; begin() runs once,
 * before anything is touched. Returns { ok, did, at, why, file, text }.
 */
export async function setUp({ look, hands, typeSecret, begin = async () => {}, values = {}, screens = SCREENS, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now, say = () => {} }) {
  const did = [];
  const tries = new Map();
  let seen, wait = 0, shown, quietSince = now(), toldVoiceOver = false, begun = false;
  const stop = (why, at = null) => ({ ok: false, did, at, why, file: seen.file, text: seen.lines.map((l) => l.text) });
  const fill = (text) => text.replace(/^\{(\w+)\}$/, (_, k) => values[k] || '');
  const words = (step) => step.click || step.tick || step.untick;
  // Where to click for a step; false when its box is already as asked, null when what it names isn't there.
  const spot = (heading, step, last) => {
    const l = words(step) && find(seen.lines, fill(words(step)), { exact: /^\{/.test(words(step)) });
    if (!l && step.at && (last || !words(step))) return [heading.x + step.at[0], heading.y + step.at[1]];
    if (!l) return last && step.click === 'Continue' && heading.x < PANE ? CONTINUE : null;
    if (step.click) return [l.x + l.w / 2, l.y + l.h / 2];
    // A box sits under the heading's first letter. Its words are no guide: Vision may or may not read the box as part of them.
    return (l.blue > TICKED) === Boolean(step.tick) ? false : [heading.x + BOX, l.y + l.h / 2];
  };
  // Every name typed on this screen reads back in its own field: clicks and typing land where they should.
  const namesRead = (at) => at.screen.do.filter((d) => d.type).every((d) => seen.lines.some((l) => find([l], values[d.type]) && Math.abs(l.y + l.h / 2 - at.heading.y - d.at[1]) < FIELD));
  const start = async () => { if (!begun) { begun = true; await begin(); } };
  const click = ([x, y]) => hands.click(Math.round(x * seen.width), Math.round(y * seen.height));

  for (;;) {
    seen = await look();
    const at = where(seen.lines, screens);
    if (at.desktop) return { ok: true, did, at: 'desktop', file: seen.file };
    const heading = at.screen?.heading || null;
    const showing = heading || (at.blank ? 'blank' : 'unknown');
    if (showing !== shown) { shown = showing; quietSince = now(); }
    if (heading && voiceOver(seen.lines)) {
      if (toldVoiceOver) return stop('VoiceOver looks on, and cmd+F5 did not turn it off', heading);
      toldVoiceOver = true;
      await start();
      await hands.key(VOICEOVER_KEY);
      say('VoiceOver: turned off');
      await sleep(3000);
      continue;
    }
    // One answered before gets the last answer's time to move on: a pane shows again for a while when its sheet closes.
    if (!at.screen || tries.has(heading)) {
      const limit = 1000 * (wait || (at.blank ? 120 : 0)) || SETTLE_MS;
      if (now() - quietSince < limit) { await sleep(2000); continue; }
      if (!at.screen) return stop(at.blank ? 'the screen is blank' : 'this screen is not in the list');
    }
    const missing = at.screen.do.map((s) => /^\{(\w+)\}$/.exec(s.click)?.[1] || s.type).filter((k) => k && !values[k]);
    if (missing.length) return stop(`this screen needs ${missing.map((k) => `--${k.replace('_', '-')}`).join(' and ')}`, heading);
    const n = (tries.get(heading) || 0) + 1;
    if (n > TRIES) return stop(at.screen.stop || `answered ${TRIES} times and still here`, heading);
    tries.set(heading, n);

    // Every step after the first is taken on a fresh picture of the same screen; if it has moved on, so do we.
    await start();
    let left = false;
    const steps = [];
    for (const [i, step] of at.screen.do.entries()) {
      let target = null, here = at.heading;
      for (let t = 0; !left; t++) {
        if (i || t) {
          await sleep(1000);
          seen = await look();
          const again = where(seen.lines, screens);
          if (again.screen !== at.screen) { left = true; break; }
          here = again.heading;
        }
        if (step.press) break;
        target = spot(here, step, t === 3);
        if (step.off) {
          const on = await seen.blueAt(target);
          if (on === null) return stop(`could not tell whether "${step.off}" is on`, heading);
          if (on < SWITCHED_ON) target = false;
        }
        if (target !== null) break;
        if (t === 3) return stop(`no "${fill(words(step))}" in sight on it (nothing here scrolls a list)`, heading);
      }
      if (left) break;
      steps.push(target === false ? `${said(step)} (already so)` : said(step));
      if (step.press) for (let k = 0; k < (step.times || 1); k++) await hands.key(step.press);
      else if (target) await click(target);
      if (step.type) { await hands.key('cmd+a'); await hands.type(values[step.type]); }
      if (step.secret) {
        await hands.key('cmd+a');
        let no;
        for (let k = 0; k < 3; k++) {
          seen = await look();
          const again = where(seen.lines, screens);
          if (again.screen !== at.screen) { left = true; break; }
          no = namesRead(again) ? await typeSecret(step.secret, `${heading}: ${step.into}`, seen.frame) : 'the names typed do not read back in their fields, so it typed no password';
          if (!no) break;
          await sleep(1000);
        }
        if (left) break;
        if (no) return stop(no, heading);
        // A password in a field that shows its text would take a name's place. Then nothing of the picture is kept or said.
        seen = await look();
        const after = where(seen.lines, screens);
        if (after.screen === at.screen && !namesRead(after)) {
          fs.rmSync(seen.file, { force: true });
          return { ok: false, did, at: heading, why: 'the names no longer read back after the password was typed, so it may be in the wrong field, in clear; the picture was deleted. Look at the Mac yourself', file: null, text: [] };
        }
      }
    }
    did.push({ screen: heading, did: steps });
    say(`${heading}: ${steps.join(', ')}`);
    wait = at.screen.wait || 0;
    quietSince = now();
    await sleep(2000);
  }
}

// The country or region this Mac is set to, as Setup Assistant's list writes it.
export function hereRegion({ run = spawnSync } = {}) {
  const code = /_([A-Z]{2})/.exec(run('/usr/bin/defaults', ['read', '-g', 'AppleLocale'], { encoding: 'utf8' }).stdout || '')?.[1];
  return code ? new Intl.DisplayNames(['en'], { type: 'region' }).of(code) : null;
}

// The real Mac: the sitter's picture, hands and sealed password, over SSH, which is the only way setup mode lets hands work.
export async function ready({ mac, status }) {
  const { status: st, via, errors } = await status();
  if (!st || !via.startsWith('ssh')) throw new Refusal('action-unavailable', `set-up needs SSH to ${mac.name}'s KVM (${errors?.join('; ') || via || 'no route'}). Run housesitter adopt ${mac.name} first`);
  if (st.name !== mac.name) throw new Refusal('action-unavailable', `this KVM is set up for ${st.name || 'no Mac'}, not ${mac.name}. Check the address, then run housesitter adopt ${mac.name}`);
  if (!st.secrets?.mac) throw new Refusal('action-unavailable', `the KVM has no password for ${mac.name}'s account. Choose one and seal it: housesitter secret ${mac.name} mac-password --kvm`);
  if (st.setup && st.setup.mac !== mac.name) throw new Refusal('action-unavailable', `setup mode is on for ${st.setup.mac}, so another Mac may be on this KVM's cables. If it is ${mac.name}, turn setup mode off on the KVM (sitter.py setup-mode off), then run this again`);
  return st;
}
