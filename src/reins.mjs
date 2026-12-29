// The Mac as one Reins screen: `housesitter ls <mac>` and `housesitter do <mac> <action> '<json>'`.
// Same shape as Ouro Reins (ourostack/ouro-ui-apple): the state, and only the actions available right now, each
// with a JSON Schema; refusals are action-unavailable (with the available names), input-invalid (with the JSON
// path) and action-failed. Exit codes: 0 ok, 2 refused, 1 failed. This is the pixel layer's contract: an
// accessibility-tree driver composes with it, and falls back to it when there is no tree (pre-boot, a frozen app):
// hackamore (ourostack/hackamore) is that driver, and uses housesitter's `open(mac)` as its pixel layer's hands.

import { validate } from '@ouro.bot/hackamore/schema';
import { Refusal } from './hands.mjs';

// One copy of the Reins schema check: hackamore's, which drives the apps above the pixels (accessibility tree).
export { validate };

const obj = (props = {}, required = []) => ({ type: 'object', properties: props, required, additionalProperties: false });
const point = { type: 'array', items: { type: 'integer', minimum: 0 }, minItems: 2, maxItems: 2 };
const ACTION_EFFECTS = Object.freeze({
  screenshot: 'private', left_click: 'others', right_click: 'others', double_click: 'others',
  type: 'others', key: 'others', scroll: 'others', unlock: 'others', want_desktop: 'others',
  power_cycle: 'others', power_on: 'others',
});

export const actionEffect = (name) => Object.hasOwn(ACTION_EFFECTS, name) ? ACTION_EFFECTS[name] : 'others';

// How old the sitter's last look is, and whether that is late by the same rule `doctor` uses (2.5 looks). A record that
// carries no usable time is unknown (fresh: null), never current. Actions that need the sitter or the KVM are offered
// only on a current record and a KVM that answered.
export function freshness(sitter, now = Date.now(), { via = null, beatMin = 10 } = {}) {
  if (!sitter || !Number.isFinite(sitter.at) || sitter.at <= 0) return { fresh: null, age_sec: null, delivery: null };
  const age = Math.max(0, now - sitter.at);
  // `fresh` is the age of the observation itself, on the direct limit; a slower outbox beat never makes an old look current.
  // `delivery` says only whether the copy arrived when the route promises (one beat plus a look), or the route is late too.
  const delivery = String(via || '').startsWith('outbox') ? (age <= (beatMin + 1) * 60000 ? 'outbox-on-time' : 'outbox-late') : via ? 'direct' : null;
  return { fresh: age <= (sitter.interval_sec || 60) * 2500, age_sec: Math.round(age / 1000), delivery };
}

export function actionsFor({ kvm, sitter, now }) {
  const a = [];
  const current = freshness(sitter, now).fresh === true;
  const add = (name, input, summary) => a.push({ name, input, summary, effect: actionEffect(name) });
  if (kvm?.video?.online === true) add('screenshot', obj({ max_width: { type: 'integer', minimum: 320, maximum: 1920 } }), "the KVM's picture of the screen (JPEG); later coordinates are in its pixels");
  if (kvm?.hid?.keyboard_online === true) {
    for (const c of ['left_click', 'right_click', 'double_click']) add(c, obj({ coordinate: point }, ['coordinate']), `${c.replace('_', ' ')} at a point in the last screenshot`);
    add('type', obj({ text: { type: 'string', minLength: 1, maxLength: 2000 } }, ['text']), 'type text (never a password: the sitter types that itself)');
    add('key', obj({ text: { type: 'string', minLength: 1 } }, ['text']), 'press a key or combo: cmd+space, Return, ctrl+shift+4');
    add('scroll', obj({ coordinate: point, scroll_direction: { enum: ['up', 'down', 'left', 'right'] }, scroll_amount: { type: 'integer', minimum: 1, maximum: 20 } }, ['scroll_direction']), 'scroll, optionally at a point');
  }
  const st = sitter?.state;
  if (sitter && current && (st === 'filevault' || st === 'degraded') && sitter.can?.unlock) add('unlock', obj(), 'ask the sitter to type its sealed copy of the password, only if its own fresh look reads the prompt');
  if (sitter && current && sitter.lock_policy && sitter.obs?.screen !== 'desktop') add('want_desktop', obj({ minutes: { type: 'integer', minimum: 1, maximum: 60 } }), 'ask the sitter to unlock the lock screen so you can drive the UI (it tries now, and keeps the request for some minutes)');
  if (sitter?.can?.plug && current) { add('power_cycle', obj(), 'smart plug off, then on by itself (one per 30 min, three a day)'); add('power_on', obj(), 'smart plug on'); }
  return a;
}

// The screen as the Reins protocol's section 1 describes it: focus, path, state, context and the actions accepted now,
// each {name, title, input?, from}. The one node is the focus, so context is empty.
export function screen(name, { kvm, sitter, sitterRead, via, now = Date.now(), beatMin }) {
  const title = (n) => { const s = n.replace(/_/g, ' '); return s[0].toUpperCase() + s.slice(1); };
  const actions = actionsFor({ kvm, sitter, now }).map((a) => {
    const takesInput = Object.keys(a.input.properties || {}).length > 0;
    return { name: a.name, title: title(a.name), ...(takesInput ? { input: a.input } : {}), from: name, summary: a.summary, effect: a.effect };
  });
  return { focus: name, path: [name], state: { kvm, sitter: sitter ? { state: sitter.state, since: sitter.since, at: sitter.at, ...freshness(sitter, now, { via: via?.sitter, beatMin }), can: sitter.can, obs: sitter.obs } : null, ...(!sitter ? { sitter_read: sitterRead || { state: 'unknown', errors: [], next: `housesitter status ${name}` } } : {}), via }, context: {}, actions };
}

// Run one action against a driver (pixels) or the sitter (unlock, power). Returns { ok, result } or throws Refusal.
export async function run(name, action, input, { scr, hands, sitter }) {
  const a = scr.actions.find((x) => x.name === action);
  if (!a) {
    const reading = ['unlock', 'want_desktop', 'power_cycle', 'power_on'].includes(action) && scr.state.sitter_read;
    const why = reading ? `: sitter ${reading.state}${reading.errors.length ? ` (${reading.errors.join('; ')})` : ''}. Next: ${reading.next}` : '';
    throw new Refusal('action-unavailable', `${action} isn't available on ${name} right now${why}`, { available: scr.actions.map((x) => x.name) });
  }
  const bad = validate(a.input ?? obj(), input ?? {});
  if (bad) throw new Refusal('input-invalid', bad.message, { path: bad.path });
  if (['unlock', 'want_desktop', 'power_cycle', 'power_on'].includes(action)) {
    const r = await sitter.op(action, action === 'want_desktop' ? (input || {}) : {});
    if (!r.ok) throw new Refusal(r.code === 'action-unavailable' ? r.code : 'action-failed', String(r.result));
    return { ok: true, result: r.result, via: r.via };
  }
  const h = await hands();
  const out = await h.computer({ action, ...input });
  return { ok: true, result: out, via: h.via };
}
