// Is the Mac's screen clear for a read, such as an Apple sign-in code? `housesitter screen-clear <mac>` answers from two
// pieces of evidence and holds nothing: no lock, no claim on the screen.
//
//   1. What is on the screen: the KVM's picture, read for text by macOS's own Vision on this Mac (kvmd's OCR fails at
//      2560x1440 on our GL-RM1PE), and the lines that belong to a sheet or a dialog (a permission prompt, a keychain or password sheet, a
//      sign-in window) or to the notification stack ("App Background Activity" and the like).
//   2. Who is acting on the screen: every click, key, typed text (its length only) and scroll that housesitter sends
//      through a KVM is appended to this Mac's action log with the time and the session that sent it. Another session's
//      action in the last few minutes means someone else is working on the screen: hold off until it has been quiet.
//
// The log lives on the Mac that sends the actions. Actions another Mac sends to the same KVM are in that Mac's log, and
// the sitter's own typing (unlock, type_secret) is in the sitter's log on the KVM.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const QUIET_MS = 5 * 60000;
const LOG_MAX_BYTES = 1 << 20;
const LOG_KEEP_LINES = 2000;

export function actionLogPath(env = process.env) {
  return env.HOUSESITTER_ACTION_LOG || path.join(env.HOME || os.homedir(), 'Library', 'Logs', 'housesitter', 'actions.jsonl');
}

// The session sending an action, from what its harness sets. HOUSESITTER_ACTOR names it outright.
export function actorOf(env = process.env, ppid = process.ppid) {
  if (env.HOUSESITTER_ACTOR) return String(env.HOUSESITTER_ACTOR).slice(0, 80);
  const ids = [['COPILOT_AGENT_SESSION_ID', 'copilot'], ['CLAUDE_CODE_SESSION_ID', 'claude'], ['CLAUDE_SESSION_ID', 'claude'], ['CODEX_SESSION_ID', 'codex'], ['OURO_SESSION_ID', 'ouro'], ['AGENCY_SESSION_ID', 'agency'], ['TERM_SESSION_ID', 'terminal']];
  for (const [k, kind] of ids) if (env[k]) return `${kind}:${String(env[k]).slice(0, 36)}`;
  if (env.SSH_CONNECTION) return `ssh:${String(env.SSH_CONNECTION).split(' ')[0]}`;
  return `pid:${ppid}`;
}

// One line per action. Never the typed text: only how long it was. Logging never breaks the action it records.
export function recordAction(mac, action, detail = {}, { file = actionLogPath(), now = Date.now(), actor = actorOf() } = {}) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.appendFileSync(file, `${JSON.stringify({ at: new Date(now).toISOString(), mac, action, ...detail, actor, pid: process.pid })}\n`, { mode: 0o600 });
    if (fs.statSync(file).size > LOG_MAX_BYTES) {
      const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
      fs.writeFileSync(file, `${lines.slice(-LOG_KEEP_LINES).join('\n')}\n`, { mode: 0o600 });
    }
  } catch { /* an unwritable log must not stop a click */ }
}

export function readActions({ file = actionLogPath(), mac = null, since = 0 } = {}) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return []; }
  const out = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let a;
    try { a = JSON.parse(line); } catch { continue; }
    const t = Date.parse(a.at);
    if (!Number.isFinite(t) || t < since) continue;
    if (mac && a.mac !== mac) continue;
    out.push({ ...a, t });
  }
  return out.sort((x, y) => x.t - y.t);
}

// OCR misreads letters ("Apo Background Activity", "Sien in"), so the patterns allow a little slack.
const DIALOG = [
  ['permission prompt', /would like to (access|find|control|use|send|record|connect)|wants (to )?access|wants to (use|control|make changes|find)|local network|to bypass system|is trying to (modify|install|unlock|add|change)/i],
  ['keychain or password sheet', /confidential information|keychain|enter (your|the) password|use password|touch id or enter|administrator (name|password)|requires? (an )?administrator/i],
  ['prompt buttons', /\bdon.?t allow\b|\balways allow\b|\ballow once\b|\bdeny\b/i],
  ['sign-in window', /global secure access|\bsi[eg]n in\b|sign-?in|login\.microsoftonline|two-factor|verification code|apple account/i],
  ['alert', /will not be able to|cannot be opened|is damaged|quit unexpectedly|wants to make changes/i],
];
const NOTE = /ap[po] backgr[o0]und act|background items? added|can (run|con|ru?n) ?in the backgr|notification cent(er|re)|\bclear all\b|\bshow (more|less)\b/i;
const PERMISSION_START = /^\s*allow\s+.+?\s+to\s+(?:access|find|control|use|send|record|connect)\b/i;
// Apple's own prompts for a sign-in code: the thing a 2FA read is for, never clutter.
const CODE_PROMPT = /sign.?in requested|verification code|apple (id|account) (sign|verif)/i;
// The menu bar and a browser's tab strip: tab titles ("Sign in to your account") are not dialogs.
const TOP_STRIP = 0.06;

// The text read off the picture: [{ text, x, y, w, h }] in fractions of the picture (top-left origin), or plain lines.
export function readScreen(lines, { width, height, real } = {}) {
  if (lines == null) return { read: false, dialogs: [], notifications: [], codePrompt: [] };
  const items = (Array.isArray(lines) ? lines : String(lines).split('\n')).map((l) => (typeof l === 'string' ? { text: l } : l)).filter((l) => l.text && l.text.trim());
  const groups = items.map((l) => [l, ...(l.alternates || [])]);
  // A shorter reading may reveal a blocker, but must not exempt the surrounding text.
  const codePrompt = items.filter((l) => CODE_PROMPT.test(l.text));
  // A line belongs to the code prompt when it sits under or beside one of its titles (its Allow / Don't Allow, its digits).
  const nearPrompt = (l) => l.x != null && codePrompt.some((p) => p.x != null && Math.abs(l.x - p.x) < 0.2 && l.y >= p.y - 0.05 && l.y - p.y < 0.3);
  const dialogs = [];
  const notifications = [];
  for (const group of groups) {
    const note = group.find((l) => NOTE.test(l.text));
    if (note) notifications.push(note);
    for (const l of group) {
      if (l === note || CODE_PROMPT.test(l.text) || nearPrompt(l)) continue;
      if (l.y != null && l.y < TOP_STRIP) continue;
      const kind = DIALOG.find(([, re]) => re.test(l.text));
      if (kind) { dialogs.push({ ...l, kind: kind[0] }); break; }
    }
  }
  // Vision gave even the garbled prompt full confidence at 3 source pixels per character.
  // A readable menu or window behind it can't establish that the screen is clear.
  const body = groups.flat().filter((l) => l.y == null || l.y >= TOP_STRIP);
  const reduced = real && (width < real.width || height < real.height);
  const uncertain = body.some((l) => l.incomplete || PERMISSION_START.test(l.text) || (l.confidence != null && l.confidence <= 0.5)
    || (l.pixelWidth != null && l.pixelWidth < 4 * l.text.trim().length));
  const read = !reduced && !uncertain && body.some((l) => /\p{L}/u.test(l.text));
  return { read, lines: items.length, dialogs, notifications, codePrompt };
}

// The verdict. clear is true, false, or null when the screen could not be read (never clear by default).
export function verdict({ screen, actions = [], me, now = Date.now(), quietMs = QUIET_MS }) {
  const recent = actions.filter((a) => now - a.t <= quietMs);
  const others = recent.filter((a) => a.actor !== me);
  const byActor = new Map();
  for (const a of recent) {
    const s = byActor.get(a.actor) || { actor: a.actor, mine: a.actor === me, count: 0, first: a.at, last: a.at, lastT: a.t, actions: [] };
    s.count += 1; s.last = a.at; s.lastT = a.t;
    s.actions.push({ at: a.at, action: a.action, ...(a.x != null ? { x: a.x, y: a.y } : {}), ...(a.combo ? { combo: a.combo } : {}), ...(a.chars ? { chars: a.chars } : {}), ...(a.direction ? { direction: a.direction } : {}) });
    byActor.set(a.actor, s);
  }
  const actors = [...byActor.values()].map(({ lastT, actions: list, ...s }) => ({ ...s, actions: list.slice(-5) }));
  const lastOther = others.length ? Math.max(...others.map((a) => a.t)) : null;
  const reasons = [];
  if (!screen.read && !screen.dialogs.length && !screen.notifications.length) reasons.push('could not read the screen reliably enough to rule out a sheet or dialog');
  if (screen.dialogs.length) reasons.push(`${screen.dialogs.length} line(s) of a sheet or dialog on screen`);
  if (screen.notifications.length) reasons.push(`${screen.notifications.length} line(s) of notifications on screen`);
  if (lastOther != null) reasons.push(`another session acted on this screen ${Math.round((now - lastOther) / 1000)} s ago: hold off until ${new Date(lastOther + quietMs).toISOString()}`);
  const clear = !screen.read ? (lastOther != null || screen.dialogs.length || screen.notifications.length ? false : null) : reasons.length === 0;
  return {
    clear,
    reasons,
    dialogs: screen.dialogs.map(({ text, kind, x, y }) => ({ kind, text, ...(x != null ? { at: [round(x), round(y)] } : {}) })),
    notifications: screen.notifications.length,
    notification_lines: screen.notifications.slice(0, 20).map((l) => l.text),
    code_prompt: (screen.codePrompt || []).map((l) => l.text),
    actors,
    hold_until: lastOther != null ? new Date(lastOther + quietMs).toISOString() : null,
    me,
  };
}

const round = (n) => Math.round(n * 1000) / 1000;

// macOS's own text recognition (Vision) on a picture file, through JavaScript for Automation: nothing to install or build.
// Read small text from overlapping parts as well as the whole frame. Enlarging a preview cannot restore lost detail.
// A part is [x, y, width, height] in fractions of the picture, from its top left. It is cut here, not with sips, which
// took the middle of the picture when asked for its top left corner, so a line was reported where it was not (2026-12-23).
const VISION_JXA = `ObjC.import('Foundation'); ObjC.import('Vision'); ObjC.import('CoreGraphics'); ObjC.import('ImageIO'); ObjC.import('AppKit');
function run(argv) {
  const img = $.CGImageSourceCreateImageAtIndex($.CGImageSourceCreateWithURL($.NSURL.fileURLWithPath(argv[0]), $()), 0, $());
  const W = $.CGImageGetWidth(img), H = $.CGImageGetHeight(img), scale = Math.max(1, 3840 / W), out = [], rep = $.NSBitmapImageRep.alloc.initWithCGImage(img);
  let incomplete = false;
  const isBlue = (x, y) => { const c = rep.colorAtXY(Math.max(0, Math.round(x)), Math.round(y)); return c.blueComponent > c.redComponent + 0.25; };
  // How blue a switch is, given its middle: 0 when it is off.
  if (argv[2]) {
    const [x, y] = JSON.parse(argv[2]);
    let n = 0;
    for (let i = 0; i < 14; i++) for (let j = 0; j < 6; j++) if (isBlue((x + (i / 13 - 0.5) * 0.02) * W, (y + (j / 5 - 0.5) * 0.01) * H)) n++;
    return Math.round(100 * n / 84) / 100;
  }
  // How blue the space before a line is, which is what a ticked box there looks like: 0 to 1 of a grid of points.
  const blue = (x, y, h) => {
    let n = 0;
    for (let i = 0; i < 14; i++) for (let j = 0; j < 6; j++) if (isBlue(x * W + (i / 5 - 1.6) * h * H, (y + h * (j + 0.5) / 6) * H)) n++;
    return Math.round(100 * n / 84) / 100;
  };
  for (const [rx, ry, rw, rh] of JSON.parse(argv[1])) {
    const w = Math.round(rw * W * scale), h = Math.round(rh * H * scale);
    const ctx = $.CGBitmapContextCreate($(), w, h, 8, 0, $.CGColorSpaceCreateDeviceRGB(), 5);
    $.CGContextSetInterpolationQuality(ctx, 3);
    $.CGContextDrawImage(ctx, $.CGRectMake(0, 0, w, h), $.CGImageCreateWithImageInRect(img, $.CGRectMake(rx * W, ry * H, rw * W, rh * H)));
    const req = $.VNRecognizeTextRequest.alloc.init; req.recognitionLevel = 0; req.usesLanguageCorrection = true;
    if (!$.VNImageRequestHandler.alloc.initWithCGImageOptions($.CGBitmapContextCreateImage(ctx), $({})).performRequestsError($([req]), Ref())) {
      incomplete = true;
      continue;
    }
    for (let i = 0; i < req.results.count; i++) {
      const o = req.results.objectAtIndex(i), b = o.boundingBox, candidate = o.topCandidates(1).objectAtIndex(0);
      const l = { text: candidate.string.js, confidence: candidate.confidence, x: rx + b.origin.x * rw, y: ry + (1 - b.origin.y - b.size.height) * rh, w: b.size.width * rw, h: b.size.height * rh };
      out.push({ ...l, pixelWidth: l.w * W, blue: blue(l.x, l.y, l.h) });
    }
  }
  if (incomplete) for (const l of out) l.incomplete = true;
  return JSON.stringify(out);
}`;

const PARTS = [[0, 0, 1, 1], ...[0, 0.25, 0.5].flatMap((x) => [0, 0.25, 0.5].map((y) => [x, y, 0.5, 0.5]))];

// Keep the longest reading for set-up, but don't lose a warning or a poor read from another tile.
export function mergeReadings(lines) {
  const kept = [];
  const overlap = (a, b) => {
    const ix = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
    const iy = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
    return (ix * iy) / Math.max(1e-9, Math.min(a.w * a.h, b.w * b.h));
  };
  for (const l of [...lines].sort((a, b) => b.text.length - a.text.length)) {
    const match = kept.find((k) => overlap(k, l) > 0.5);
    if (match) (match.alternates ??= []).push(l);
    else kept.push({ ...l });
  }
  return kept.sort((a, b) => a.y - b.y || a.x - b.x);
}

export function visionText(file, { run = spawnSync, platform = process.platform, parts = PARTS } = {}) {
  if (platform !== 'darwin') return null;
  const r = run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', VISION_JXA, file, JSON.stringify(parts)], { encoding: 'utf8', timeout: 180000, maxBuffer: 8 << 20 });
  try { return r.status === 0 ? mergeReadings(JSON.parse(r.stdout)) : null; } catch { return null; }
}

// How blue the switch around a point of the picture is ([x, y], in fractions of it): 0 when it is off; null when unreadable.
export function blueAt(file, at, { run = spawnSync } = {}) {
  const r = run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', VISION_JXA, file, '[]', JSON.stringify(at)], { encoding: 'utf8', timeout: 60000 });
  return r.status === 0 && r.stdout.trim() ? Number(r.stdout) : null;
}

export function renderClear(v, { file, via } = {}) {
  const out = [`${v.clear === true ? '✓ clear' : v.clear === false ? '✗ not clear' : '? unknown'}${file ? `  ${file}` : ''}${via ? ` via ${via}` : ''}`];
  for (const r of v.reasons) out.push(`  - ${r}`);
  for (const d of v.dialogs.slice(0, 15)) out.push(`  ${d.kind}: "${d.text}"${d.at ? ` at ${d.at.join(',')}` : ''}`);
  if (v.code_prompt.length) out.push(`  Apple's code prompt is up (not clutter): "${v.code_prompt[0]}"`);
  if (file) out.push('  To click, take a housesitter screenshot and use its pixels, not this picture\'s.');
  if (v.notifications) out.push(`  notifications: ${v.notifications} line(s), like "${v.notification_lines[0]}"`);
  out.push(v.actors.length ? '  acting on this screen in the last 5 minutes:' : '  no one has acted on this screen through housesitter in the last 5 minutes');
  for (const a of v.actors) out.push(`    ${a.actor}${a.mine ? ' (you)' : ''}: ${a.count} action(s), last at ${a.last}: ${a.actions.map((x) => `${x.action}${x.x != null ? ` ${x.x},${x.y}` : ''}${x.combo ? ` ${x.combo}` : ''}`).join('; ')}`);
  return out.join('\n');
}
