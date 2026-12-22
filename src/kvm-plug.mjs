// A smart plug on the KVM's own power cord, and only there: `housesitter plug <mac> adopt|status|prove|watch --kvm`.
//
// It is the last resort for a KVM that can't restart itself. The KVM can't switch the plug that feeds it, so one Mac holds
// the plug: the one that ran adopt, which should be a Mac that stays up when the watched one is down. It looks every minute
// and cuts the power for CUT_SEC only on evidence that lasted:
//   unreachable: SSH and HTTPS both dead for DEAD_MIN, nothing new from the sitter in its outbox, and the plug itself
//                answering this Mac, so it is not this Mac's network that is down. If its web page still answers, or there
//                is no outbox to read, that takes UNSURE_MIN.
//   blind:       the sitter answers and there is a video signal, but it can't read a picture. It restarts the KVM's video
//                first (revive), and cuts only when it is still blind DEAD_MIN after that.
// A look that can't tell (a missed plug, a silent sitter behind a live SSH) never cuts, and never wipes what earlier looks
// saw. At most MAX_CUTS a day, whatever happens in between. The Mac beside the KVM has its own power, so a cut never
// restarts it. The plug turns itself back on (toggle_after), even if this Mac dies in the middle.

import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { rpc } from './plug.mjs';

const MIN = 60000;
const DAY = 86400000;
export const CUT_SEC = 10;
export const DEAD_MIN = 15;
export const BEAT_SLACK_MIN = 5; // a KVM with only its outbox left is heard once a beat; wait that long and a little more
export const UNSURE_MIN = 60; // there is no outbox, or it can't be read: the sitter may be alive where this Mac can't see
export const REVIVE_MIN = 5;
export const MAX_CUTS = 2; // a day: a third won't help either, so say so and stop
export const MIN_LOOKS = 5; // looks that saw it, with the plug answering; minutes alone could be two looks far apart
export const GAP_MIN = 10; // longer between looks: this Mac was asleep or off, and saw nothing meanwhile
export const EVERY_SEC = 60;
export const PASS_MS = 5 * MIN; // a pass that hangs must end, or launchd never starts the next
export const SSH_MS = 15000; // a KVM out of memory can take the connection and then say nothing
export const HTTPS_MS = 10000;

export const statePath = (name, home = os.homedir()) => path.join(home, '.config', 'housesitter', `kvm-plug-${name}.json`);
export const jobLabel = (name) => `bot.ouro.housesitter.kvm-plug.${name.replace(/[^A-Za-z0-9.-]/g, '-')}`;
export const loadState = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch { return {}; } };
export function saveState(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(state, null, 2));
  fs.renameSync(`${file}.tmp`, file);
}

// A signal, and no way to read it: OCR failed and no frame decoded. A screen it can see but doesn't know is not blind.
export const isBlind = (status) => { const o = status?.obs || {}; return o.video === true && Boolean(o.ocr_error) && o.eyes !== 'frame'; };
// ssh reached the KVM if it logged in, or if the KVM itself turned this key away.
export const sshAlive = (r) => r.status === 0 || /permission denied|host key verification|identification has changed/i.test(r.stderr || '');

// Any HTTP answer, a refusal included, is a KVM that is up. The deadline covers the whole exchange: a KVM out of memory
// can take the connection and never finish the TLS handshake. No password is sent, so no certificate is checked.
export const httpsAnswers = (url, { ms = HTTPS_MS } = {}) => new Promise((resolve) => {
  const done = (v) => { clearTimeout(timer); req.destroy(); resolve(v); };
  const timer = setTimeout(() => done(false), ms);
  const req = https.request(url, { method: 'HEAD', rejectUnauthorized: false, agent: false }, () => done(true));
  req.on('error', () => done(false));
  req.end();
});

// What this Mac can see now. `sitter` is 'sees', 'blind' or null (can't tell); the outbox is read only when SSH is dead.
// `heard` is whatever stamp the sitter's last report carries: only a change of it means anything here, because it is the
// KVM's clock, not this Mac's.
export async function look({ plug, ssh, https: web, sitter, outboxAt }) {
  // SSH first and alone: it blocks this process, so a plug asked at the same time would seem to have timed out.
  const s = await ssh().then(sshAlive, () => false);
  const [p, h] = await Promise.all([plug().catch((e) => ({ error: e.message })), web().catch(() => false)]);
  const seen = { plug: p, ssh: s, https: h, sitter: null, heard: null };
  if (s) { const st = await sitter().catch(() => null); if (st) seen.sitter = isBlind(st) ? 'blind' : 'sees'; }
  else try { seen.heard = await outboxAt(); } catch (e) { seen.outbox_error = e.message; }
  return seen;
}

// Pure: what is seen now and what was seen before → what to do: null, 'revive', 'cut', 'turn-on' or 'tell' (`about` says
// what). Three kinds of evidence are kept apart, so one odd look never wipes another kind:
//   silent: SSH is dead. Only SSH, a sitter that sees, or a new report in the outbox ends it: a web page can outlive the rest.
//   blind:  the sitter answers without a picture. Only a sitter that sees ends it.
//   mute:   SSH answers but the sitter says nothing fresh. Never a reason to cut: SSH can still mend it.
export function judge(seen, before, now, { beatMin = 10 } = {}) {
  const s = { ...before, cuts: (before.cuts || []).filter((at) => now - at < DAY).map((at) => Math.min(at, now)) };
  s.said = Object.fromEntries(Object.entries(before.said || {}).filter(([, at]) => now >= at && now - at < DAY)); // each is said once a day
  const forget = () => { s.silent = null; s.blind = null; s.mute_since = null; s.plug_bad_since = null; };
  // This Mac was asleep, or its clock was set back: what it saw before says nothing about the time between.
  if (s.last_look_at && (now < s.last_look_at || now - s.last_look_at > GAP_MIN * MIN)) forget();
  s.last_look_at = now;
  const lasted = (t, min) => t != null && now - t >= min * MIN;
  const mins = (t) => Math.round((now - t) / MIN);
  const out = (act, why, about) => ({ state: { ...s, why }, act, why, about });
  const tell = (about, why) => out(s.said[about] ? null : 'tell', why, about);

  if (seen.sitter === 'sees') { forget(); return out(null, 'the KVM answers and sees'); }
  if (seen.ssh) s.silent = null;
  if (seen.sitter === 'blind') s.mute_since = null;
  s.plug_bad_since = seen.plug.error ? s.plug_bad_since ?? now : null;
  if (seen.ssh && !seen.sitter) {
    s.mute_since ??= now;
    const why = `the KVM answers SSH, but its sitter has had no fresh look for ${mins(s.mute_since)} min`;
    return lasted(s.mute_since, UNSURE_MIN) ? tell('mute', why) : out(null, why);
  }
  const kind = seen.ssh ? 'blind' : 'silent';
  s[kind] ??= { since: now, looks: 0 };
  const b = s[kind];
  if (kind === 'silent') {
    if (seen.https) b.web_at = now;
    if (seen.heard != null) {
      if (b.heard != null && b.heard !== seen.heard) { s.silent = null; return out(null, 'SSH is dead, but its sitter has just reported through the outbox'); }
      if (b.heard == null) { b.heard = seen.heard; b.heard_since = now; }
    }
  }
  if (seen.plug.error) {
    const why = `the KVM is ${kind}, but its plug can't be used from this Mac (${seen.plug.error}), so it may be this network`;
    return lasted(s.plug_bad_since, UNSURE_MIN) ? tell('plug', why) : out(null, why);
  }
  if (kind === 'silent' && !seen.https && seen.plug.on === false) return out('turn-on', 'the KVM is dark because its plug is off', 'plug-off');
  b.looks += 1;
  if (kind === 'blind' && !b.revived_at) return out(b.looks >= MIN_LOOKS && lasted(b.since, REVIVE_MIN) ? 'revive' : null, `the KVM has a video signal but no readable picture for ${mins(b.since)} min`);

  let due;
  let why;
  if (kind === 'blind') {
    due = lasted(b.revived_at, DEAD_MIN);
    why = `the KVM is still blind ${mins(b.revived_at)} min after its video was restarted`;
  } else {
    const dark = Math.max(b.since, b.web_at ?? 0); // when its web page last answered
    const unheard = (min) => !seen.outbox_error && lasted(b.heard_since, min);
    const wait = Math.max(DEAD_MIN, beatMin + BEAT_SLACK_MIN);
    due = (lasted(dark, wait) && unheard(wait)) || unheard(UNSURE_MIN) || lasted(dark, UNSURE_MIN);
    why = `SSH to the KVM has been dead for ${mins(b.since)} min, ${seen.https ? 'though its web page answers' : `HTTPS for ${mins(dark)} min, while its plug answers`}${seen.outbox_error ? `; its outbox can't be read (${seen.outbox_error})` : b.heard_since ? `; its sitter has reported nothing new for ${mins(b.heard_since)} min` : ''}`;
    if (!due && lasted(b.since, UNSURE_MIN)) return tell('unsure', `${why}. That is not enough to cut its power on`);
  }
  if (!due || b.looks < MIN_LOOKS) return out(null, why);
  return s.cuts.length >= MAX_CUTS ? tell('cuts', `${why}; its power was already cut ${MAX_CUTS} times in a day`) : out('cut', why);
}

export const cut = (host, password, { call = rpc } = {}) => call(host, 'Switch.Set', { id: 0, on: false, toggle_after: CUT_SEC }, { password });
export const turnOn = (host, password, { call = rpc } = {}) => call(host, 'Switch.Set', { id: 0, on: true }, { password });

// One look, and at most one action. A cut is written down before it is made, so a crash can't make it twice, and one the
// plug didn't confirm still counts: it may have happened.
export async function pass({ name, look: see, cut: doCut, on, revive, tell, load, save, beatMin, now = Date.now }) {
  const r = judge(await see(), load() || {}, now(), { beatMin });
  const s = r.state;
  let did = null;
  // Only a message that got out counts; otherwise the next look tries again.
  const say = async (title, body) => { if (!s.said[r.about] && await tell(title, body)) s.said[r.about] = now(); };
  if (r.act === 'revive') {
    s.blind.revived_at = now();
    save(s);
    did = await revive().then((x) => `restarted its video: ${x}`, (e) => `could not restart its video: ${e.message}`);
  } else if (r.act === 'cut') {
    const what = s.silent ? 'unreachable' : 'blind';
    s.cuts.push(now());
    s.silent = null; // it boots now, so the evidence starts again
    s.blind = null;
    save(s);
    did = await doCut().then(() => `cut its power for ${CUT_SEC} s`, (e) => `tried to cut its power, but the plug did not confirm it: ${e.message}`);
    await tell(`${name}'s KVM was ${what}`, `Why: ${r.why}. What Housesitter did: ${did}. ${name} itself is on its own power and was not touched.`);
  } else if (r.act === 'turn-on') {
    s.silent = null;
    did = await on().then(() => 'turned the plug on', (e) => `could not turn the plug on: ${e.message}`);
    await say(`The plug of ${name}'s KVM was off`, `What Housesitter did: ${did}. If someone turned it off on purpose, stop this first: housesitter plug ${name} watch --kvm --uninstall`);
  } else if (r.act === 'tell') {
    await say(`${name}'s KVM needs a look`, `Why: ${r.why}. ${name} may not be unlocked or seen through it until it is well. ${r.about === 'mute' ? 'SSH to it works, so start there.' : 'Check its power light, its plug and its network cable.'}`);
  }
  s.last_look_at = now(); // the end of the pass: a slow action is not a gap
  save(s);
  return { act: r.act, why: r.why, did, state: s };
}

// Why this plug can't be the KVM's, or null: it is the one the sitter switches for the Mac. `power` is the sitter's own
// setting (undefined when it couldn't be asked), `local` this Mac's record of the same.
export function plugTaken(plug, power, local) {
  if (power === undefined) return "the KVM can't be asked which plug is the Mac's, so this one might be it";
  const bare = (v) => String(v || '').replace(/[:-]/g, '').toUpperCase();
  const host = (p) => { try { return new URL(p.url).hostname; } catch { return null; } };
  return [power, local].some((p) => p && ((p.mac && bare(p.mac) === bare(plug.mac)) || (host(p) && host(p) === plug.ip))) ? "that plug is the Mac's own, and one plug never does both" : null;
}

// One attended cut, watched until the KVM is back: a new boot of the KVM, then a look by its sitter that is newer than the
// first one read after that boot. Only changes are compared, because a KVM that lost power may have the wrong time.
export async function prove({ bootId, sitterAt, cut: doCut, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now, waitMs = 5 * MIN }) {
  const before = await bootId();
  if (!before) return { ok: false, why: 'the KVM does not answer over SSH, so there is nothing to compare with' };
  const t0 = now();
  await doCut();
  let boot_s = null;
  let first = null;
  while (now() - t0 < waitMs) {
    await sleep(5000);
    const id = await bootId().catch(() => null);
    if (id === before && now() - t0 > (CUT_SEC + 20) * 1000) return { ok: false, why: "the KVM never went down: its power cord isn't on this plug, or something else powers it too. If a Mac went down instead, take its cord off this plug" };
    if (!id || id === before) continue;
    boot_s ??= Math.round((now() - t0) / 1000);
    const at = await sitterAt().catch(() => null);
    if (at == null) continue;
    if (first != null && at !== first) return { ok: true, boot_s, sitter_s: Math.round((now() - t0) / 1000) };
    first ??= at;
  }
  return { ok: false, boot_s, why: boot_s ? `the KVM is up again, but its sitter has not looked at the screen within ${waitMs / MIN} min` : `the KVM did not answer within ${waitMs / MIN} min of the cut` };
}
