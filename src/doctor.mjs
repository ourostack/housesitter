// `housesitter doctor <mac>` (and `status`): one screen with everything that matters. What the KVM sees right now,
// the Mac, the KVM, the password gate, the budgets, the last bad stretch and what it did about it, and what to do
// next. Every line comes from a live read (the KVM's API, the sitter's status) or says that it couldn't read it.

import { age, beside, clock, glimpse, painter, rows, wordmark } from './paint.mjs';
import { peerKid } from './adopt.mjs';
import { macHost } from './config.mjs';
import { alertFacts, currentStatus } from './kvm-alerts.mjs';
import { pluginItem } from './kvm-plugin.mjs';
import { sitterItem } from './kvm-update.mjs';
import { reportsItem } from './kvm-reports.mjs';
import { watchOnly } from './kvm-vault.mjs';
import { oomItems, replyItem, tailscaledItem } from './sitter.mjs';

const STATE = {
  healthy: ['ok', 'up, at its desktop'], degraded: ['warn', 'up, but something is off'], filevault: ['warn', 'waiting to be unlocked, or still starting up'],
  hung: ['bad', 'frozen: no answer, the screen is not moving'], off: ['bad', 'off'], down: ['bad', 'not answering'], unknown: ['off', 'unknown: nothing to go on yet'], awaited: ['off', 'waiting for its Mac to be plugged in'],
};

const SCREEN = {
  desktop: 'a desktop', filevault: 'the FileVault screen', login: 'a login or lock screen', blank: 'black: asleep, off or no picture', unknown: 'not a desktop',
};

// A ledger result, without its parenthetical detail, cut at a word and marked when cut.
const short = (r, n = 70) => { const t = String(r).replace(/ \([^)]*\)?.*$/, ''); return t.length <= n ? t : `${t.slice(0, n).replace(/\s+\S*$/, '')}…`; };

// Who can get into the KVM right now, from src/kvm-access.mjs: this Mac, each controller Mac and the vault, each by getting
// in, not by a file being there. On 2026-12-21 everyone took the root key to be only on the mini, which was down, while
// ouroboros-host had one that worked all day. Two that work at least, so losing one Mac never locks everyone out.
const MARK = { yes: '✓', no: '✗', none: 'none', unknown: '?' };
const LABEL = { rootKey: 'root key', password: 'admin password' };
export const accessLine = (homes) => Object.entries(LABEL).map(([k, label]) => `${label}: ${homes.map((h) => `${h.where} ${MARK[h[k]]}`).join(', ')}`).join(' · ');

// Status reports whether the sitter would accept each Mac's key, not who holds it or what the owner authorized.
// A key keeps the ID it was made with, so each Mac says its own (null: it has no key). A housesitter too old to say is
// matched by the Mac's name, never its SSH alias. Two names can collapse to the same shortened ID.
export function signingFacts(mac, sit, access, now) {
  if (!mac.controllers && !mac.kvm?.endpoints?.length) return null;
  const listed = new Set((mac.controllers || []).map(macHost));
  const isListed = (h) => h.where !== 'vault' && (h.self || listed.has(macHost(h.where)));
  // This Mac under a name that isn't listed (desk.lan for desk) is the listed Mac whose name made its key's ID.
  const me = access[0];
  const mine = me?.signer && !isListed(me) ? access.find((h) => h.self === null && peerKid(h.where) === me.signer) : null;
  const homes = access.filter(isListed).map((h) => h === mine ? { ...me, where: h.where, self: me.where } : h);
  const ids = homes.map((h) => h.signer === null ? null : `peer-${h.signer || peerKid(h.self || h.where)}`);
  const secrets = currentStatus(mac, sit, now) ? sit.status.secrets : null;
  const flags = secrets && typeof secrets === 'object' && !Array.isArray(secrets) ? secrets : null;
  const controllers = homes.map(({ where, self, signer }, i) => {
    const id = ids[i];
    let state = 'unknown';
    if (!flags) state = 'unknown';
    else if (id && ids.indexOf(id) !== ids.lastIndexOf(id)) state = 'ambiguous';
    // It didn't answer, so its alias is the only name to go by: enough for a warning, never for "missing".
    else if (self === null) state = flags[id] === true ? 'unchecked' : 'unknown';
    else if (!id || !Object.hasOwn(flags, id)) state = 'missing';
    else if (flags[id] === true) state = 'readable';
    else if (flags[id] === false) state = 'unreadable';
    return { where, state, ...(state === 'ambiguous' && signer && signer !== peerKid(self || where) ? { copied: true } : {}) };
  });
  const incomplete = controllers.length < 2 || controllers.some((c) => c.state === 'missing' || c.state === 'unreadable');
  const covered = controllers.every((c) => c.state === 'readable');
  // A Mac that is down or slow has lost no key.
  const spare = controllers.some((c) => c.state === 'readable') && controllers.every((c) => c.state === 'readable' || c.state === 'unchecked');
  return { state: incomplete ? 'incomplete' : covered ? 'covered' : spare ? 'unchecked' : 'unknown', controllers };
}

export const signingBlocked = (signing) => Boolean(signing) && !['covered', 'unchecked'].includes(signing.state);

export function signingItem(name, { state, controllers }) {
  const details = controllers.map((c) => `${c.where} ${{ missing: 'not listed', unchecked: 'not checked' }[c.state] || c.state}`).join(', ');
  const text = `signing keys on the KVM: ${details || 'no controllers listed'}`;
  if (state === 'covered') return { dot: 'ok', text };
  if (state === 'unchecked') return { dot: 'warn', text: `${text}. A Mac didn't answer; the KVM reads a key under its name` };
  if (controllers.length < 2) return { dot: 'bad', text: `${text}; need two controllers`, fix: { cmd: `housesitter controller add ${name} <host>`, why: 'from a Mac that administers the KVM, add a second Mac' } };
  const missing = controllers.find((c) => c.state === 'missing' || c.state === 'unreadable');
  if (missing) return { dot: 'bad', text, fix: { cmd: `housesitter controller add ${name} ${missing.where}`, why: `from another controller, have ${missing.where} seal its signing key` } };
  // Only the Mac whose ID isn't its own name's needs a new key: a new one for the other would replace a key that works.
  const twins = controllers.filter((c) => c.state === 'ambiguous');
  const copy = twins.find((c) => c.copied);
  if (twins.length) return { dot: 'bad', text, fix: { cmd: `housesitter controller add ${name} ${(copy || twins.at(-1)).where}`, why: `two Macs have the same signing ID. First, on ${(copy || twins.at(-1)).where}, ${copy ? '' : "give it a hostname that differs from the other's in the first 20 characters and "}move peer-key.json out of its housesitter config folder; then run this from the other Mac` } };
  return { dot: 'bad', text, fix: { cmd: `housesitter status ${name}`, why: 'check the controller names and get a fresh report from the sitter' } };
}

export function accessSection(name, homes, { watchOnly = false } = {}) {
  const items = [];
  const todo = [];
  if (!homes?.length) return { items, todo, blocked: false };
  const kinds = Object.keys(LABEL);
  const at = (k, ...states) => homes.filter((h) => states.includes(h[k]));
  const few = kinds.filter((k) => at(k, 'yes').length < 2);
  items.push({ dot: few.length ? 'bad' : homes.every((h) => h.rootKey === 'yes' && h.password === 'yes') ? 'ok' : 'warn', text: accessLine(homes) });
  for (const h of homes) if (h.why) items.push({ dot: 'off', text: `${h.where}: ${h.why}` });
  const here = homes[0];
  const kept = homes.find((h) => h.where === 'vault');
  const bad = kinds.filter((k) => here[k] === 'no' || here[k] === 'none');
  if (bad.length) {
    const from = homes.find((h) => h !== here && h !== kept && h.rootKey === 'yes' && h.password === 'yes');
    const stale = bad.filter((k) => here[k] === 'no').map((k) => ({ rootKey: `its root key (~/.ssh/housesitter-${name}-ecdsa)`, password: `its admin password (Keychain item housesitter/${name}-kvm-admin)` }[k]));
    // The vault helps only where its own copy was seen to work. What is here and refused is never replaced by itself.
    if (!watchOnly && kept && bad.every((k) => kept[k] === 'yes')) todo.push({ cmd: `housesitter doctor ${name}`, why: stale.length ? `after you move aside ${stale.join(' and ')}, which the KVM refuses: it then puts back the vault's` : `puts back this Mac's ${bad.map((k) => LABEL[k]).join(' and ')} from the vault` });
    else todo.push({ cmd: `housesitter controller add ${name} ${here.where}`, why: `on a Mac that gets into the KVM${from ? ` (${from.where})` : ''}: this Mac gets the admin password, the pinned host key and its own root key` });
  }
  // Not checked is not refused: a Mac that is asleep, or a KVM that is down, has lost no keys.
  const names = (hs) => hs.map((h) => h.where).join(' and ');
  for (const k of few) {
    const [works, lost, silent] = [at(k, 'yes'), at(k, 'no', 'none'), at(k, 'unknown')];
    items.push({ dot: 'bad', text: `${LABEL[k]}: ${works.length ? `only ${names(works)}'s works` : 'none was seen to work'}${lost.length ? `; refused or missing on ${names(lost)}` : ''}${silent.length ? `; not checked on ${names(silent)}, which says nothing about whether it works there` : ''}${works.length && !silent.length ? '. Lose it, and nobody can administer the KVM, even though it is up' : ''}` });
  }
  if (few.length && !todo.length && here.rootKey === 'yes' && here.password === 'yes' && kept && few.some((k) => kept[k] === 'none' || kept[k] === 'no')) todo.push({ cmd: `housesitter controller backup ${name}`, why: 'keeps this Mac\'s keys to the KVM in its agent\'s vault. Or give another Mac its own: housesitter controller add <mac> <host>' });
  return { items, todo, blocked: few.length > 0 };
}

// This Mac's own half. `has(ref)` asks the Keychain (null: it can't tell), `exists(path)` the disk; a root key works when `shell` is true:
// `ssh … true` with it exited 0. The sitter answering is not enough: a watch-only key answers status.
export function adminFacts({ name, mac = {}, shell = false, has, exists, here, keyPath, signer }) {
  const passwordRef = mac.kvm?.admin_password || `keychain:housesitter/${name}-kvm-admin`;
  const rootKey = !exists(keyPath) ? null : shell === true;
  return { here, password: has(passwordRef), passwordRef, rootKey, keyPath, ...(signer === undefined ? {} : { signer }) };
}

// One line for an outbox token, from what GitHub last said of it (`seen`: { expires, rejected }); null when nothing did.
// The 20 December classic PAT expired with no warning and silenced the outbox, so it warns two weeks ahead.
export function tokenItem(whose, seen, now, fix) {
  if (!seen) return null;
  const what = `${whose} GitHub token for the outbox`;
  if (seen.rejected) return { dot: 'bad', text: `${what}: refused (HTTP ${seen.rejected}), expired or revoked`, fix };
  if (!seen.expires) return { dot: 'ok', text: `${what}: no expiry` };
  const at = Date.parse(String(seen.expires).replace(' ', 'T').replace(' UTC', 'Z'));
  const days = Math.floor((at - now) / 86400000);
  const date = new Date(at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC', ...(new Date(at).getUTCFullYear() !== new Date(now).getUTCFullYear() ? { year: 'numeric' } : {}) });
  return days <= 14 ? { dot: 'warn', text: `${what} expires in ${days} days (${date})`, fix } : { dot: 'ok', text: `${what} expires ${date}` };
}

export function kvmAlertItems({ mac, external, external_configured, peers, plug, fleet }, now) {
  const items = [];
  for (const p of peers || []) {
    if (!p.at) items.push({ dot: 'off', text: `KVM ${p.kvm} lists this KVM but hasn't confirmed a recent watch` });
    else {
      const who = p.app === true ? `iPhone app: phone registered with ${p.kvm}` : p.app === false ? `iPhone app: no phone registered with ${p.kvm}` : `iPhone app: registration unknown on ${p.kvm}`;
      const last = p.answered_at < p.at ? `; last answer ${age(now - p.answered_at)} ago` : '';
      items.push({ dot: p.app && !last ? 'ok' : 'warn', text: `KVM ${p.kvm} watches this KVM (last check ${age(now - p.at)} ago${last}) · ${who}` });
    }
  }
  if (fleet) {
    const check = fleet.active ? 'this Mac checked in recently' : fleet.scheduled ? 'recent check-in unconfirmed' : 'scheduled check-in unconfirmed';
    const silent = peers?.some((p) => p.silent);
    const send = fleet.send_recorded === true ? '; send recorded, receipt unknown' : fleet.send_recorded === false ? '; no send recorded' : silent ? '; send unconfirmed' : '';
    items.push({ dot: fleet.active && (!silent || fleet.send_recorded === true) ? 'ok' : 'warn', text: `agent alerts configured here; ${check}${send}` });
  }
  if (mac) {
    const by = mac.local ? ' on this Mac' : mac.by ? ` (reported as ${mac.by})` : '';
    const who = mac.notify ? `${mac.notify} configured` : mac.local ? 'no usable ntfy destination in this config' : 'alert destination unknown';
    if (mac.fresh) items.push({ dot: mac.notify && !mac.last_alert_failed ? 'ok' : 'warn', text: `Mac watch${by}: last check ${age(now - mac.at)} ago; ${who}${mac.last_alert_failed ? '; last alert failed' : ''}` });
    else items.push({ dot: 'warn', text: `Mac watch${by}: ${mac.at ? `last checked ${age(now - mac.at)} ago` : 'check time unknown'}. Is housesitter watch-kvm running there?` });
  }
  if (plug) items.push({ dot: 'ok', text: `this Mac's KVM plug watch is configured to tell the agent${plug.agent ? ` ${plug.agent}` : ''} about problems and repairs` });
  if (external) items.push({ dot: 'ok', text: "the sitter reports a dead man's switch for this KVM; recipients are set there" });
  else if (external_configured) items.push({ dot: external === false ? 'warn' : 'off', text: `dead man's switch configured on this Mac; ${external === false ? 'the sitter reports none' : 'monitoring status unknown'}` });
  if (!items.length) items.push({ dot: 'off', text: peers === null ? 'no KVM watch confirmed here; other KVMs: unknown' : 'no KVM watch or alert recipient confirmed here' });
  return items;
}

export function buildDoctor({ name, mac = {}, kvm = null, sit = null, now = Date.now(), access = null, signing = access && signingFacts(mac, sit, access, now), plugin, sitter, reports, outboxToken = null, alerts = alertFacts({ mac, sit, now }), startup }) {
  const st = sit?.status || null;
  const todo = [];
  const sec = [];

  // the Mac
  const mItems = [];
  if (st) {
    const [dot, words] = STATE[st.state] || ['off', st.state];
    mItems.push({ dot, text: `${words}${st.since ? ` for at least ${age(now - st.since)} (since ${clock(st.since, now)})` : ''}` });
  } else mItems.push({ dot: 'off', text: `${sit?.reading?.state === 'unconfigured' ? 'sitter not configured' : 'no word from its sitter'}${sit?.errors?.length ? ` (${sit.errors.join('; ')})` : ''}${!kvm?.error && sit?.reading?.next ? `. Next: ${sit.reading.next}` : ''}` });
  sec.push({ label: 'THE MAC', items: mItems });

  // the KVM
  const kItems = [];
  if (!kvm) kItems.push({ dot: 'off', text: 'not asked' });
  else if (kvm.error) { kItems.push({ dot: 'bad', text: `not reached: ${kvm.error}` }); todo.push({ cmd: `housesitter adopt ${name} --address <kvm ip>`, why: 'check the address, the cable and the tailnet' }); }
  else {
    kItems.push({ dot: 'ok', text: `${kvm.model || 'kvmd'}${kvm.version ? ` · kvmd ${kvm.version}` : ''} · via ${String(kvm.via).replace(' (fallback)', '')}` });
    const v = kvm.video || {};
    // GLKVM says "streamer": null while nobody is watching; the sitter reads its HDMI receiver directly.
    const hdmi = v.online ? v.resolution : v.online == null && st?.obs?.hdmi ? `${st.obs.hdmi.replace('x', '×')} (read by the sitter; no viewer open)` : 'no signal';
    const seen = v.online || (v.online == null && st?.obs?.hdmi);
    kItems.push({ dot: kvm.hid?.keyboard_online && seen ? 'ok' : 'warn', text: `keyboard ${kvm.hid?.keyboard_online ? 'online' : 'OFFLINE'} · HDMI ${hdmi}` });
  }
  if (mac.kvm && !mac.kvm.tls_sha256) kItems.push({ dot: 'warn', text: 'its certificate is not pinned' });
  if (st?.tailscaled) kItems.push(tailscaledItem(st.tailscaled, now));
  kItems.push(...oomItems(st, now));
  const ing = st?.ingress;
  if (ing?.ok) kItems.push({ dot: 'ok', text: `reached by ${ing.mode === 'tailnet' ? 'the tailnet only' : 'the LAN\'s private addresses and the tailnet'} (SSH, HTTP, HTTPS) · read back ${age(now - (ing.checked_at || ing.at))} ago` });
  else if (ing) {
    kItems.push({ dot: 'bad', text: `NOT filtering who reaches it${ing.since ? ` since ${clock(ing.since, now)}` : ''}: ${short(ing.detail || ing.drifted || 'unknown', 90)}` });
    todo.push({ cmd: `housesitter adopt ${name}`, why: 'puts the KVM\'s rules back in place, and says why if it can\'t' });
  }
  if (typeof st?.streamer_restarts_hour === 'number') {
    const n = st.streamer_restarts_hour;
    kItems.push(n >= 2 ? { dot: 'warn', text: `kvmd's streamer restarted ${n} times in the last hour (at least; counted at the sitter's looks): each start takes video-encoder memory, which ran out on the Comet (2026-11-19)` }
      : { dot: 'ok', text: `kvmd's streamer: ${n ? 'restarted once' : 'no restarts'} in the last hour` });
  }
  if (st && st.streamer_forever === false) {
    kItems.push({ dot: 'warn', text: 'kvmd\'s streamer stops between looks: each picture restarts the encoder, which ran out of memory on the Comet (2026-11-19)' });
    todo.push({ cmd: `housesitter adopt ${name}`, why: 'sets kvmd\'s streamer to stay up (forever: true) and reads it back' });
  }
  const bt = st?.boot;
  if (bt && typeof bt === 'object') {
    const via = bt.via === 'cron' ? ', via cron self-heal' : bt.via === 'init' ? ', via init' : bt.via === 'systemd' ? ', via systemd' : '';
    if (bt.started && bt.at_boot === true) {
      const after = typeof bt.start_uptime_sec === 'number' ? ` (${age(bt.start_uptime_sec * 1000)} after boot${via})` : via ? ` (${via.slice(2)})` : '';
      kItems.push({ dot: 'ok', text: `sitter started at the last boot${after}` });
    } else if (bt.started && bt.at_boot === false) {
      const after = typeof bt.start_uptime_sec === 'number' ? age(bt.start_uptime_sec * 1000) : null;
      const heal = bt.init === 'busybox' && bt.cron_heal === true ? '; cron self-heal is installed' : '';
      if (bt.via === 'adopt') {
        kItems.push({ dot: 'off', text: `sitter boot start not proven yet (started by adopt${after ? `, ${after} after boot` : ''}${heal})` });
      } else {
        kItems.push({ dot: 'warn', text: `sitter did NOT start at the last boot${after ? ` (first started ${after} after boot${heal})` : heal ? ` (${heal.slice(2)})` : ''}` });
      }
    } else if (bt.started === false && bt.at_boot === false) {
      const up = typeof bt.uptime_sec === 'number' ? ` (KVM up ${age(bt.uptime_sec * 1000)})` : '';
      kItems.push({ dot: 'bad', text: `sitter did NOT start at the last boot${up}` });
    } else if (bt.started === false) {
      const up = typeof bt.uptime_sec === 'number' ? ` (KVM booted ${age(bt.uptime_sec * 1000)} ago)` : '';
      kItems.push({ dot: 'off', text: `sitter has not started yet${up}` });
    }
    if (bt.init === 'busybox' && bt.cron_heal === false) {
      kItems.push({ dot: 'warn', text: 'no cron self-heal for the sitter at boot (rcS on GL.iNet Comet firmware can skip S99housesitter)' });
      todo.push({ cmd: `housesitter adopt ${name}`, why: 'installs the every-minute cron self-heal next to S99housesitter' });
    }
  }
  const replies = replyItem(st?.agent, now);
  if (replies) kItems.push(replies);
  if (sitter) kItems.push(sitterItem(sitter, name));
  if (plugin) kItems.push(pluginItem(plugin, name));
  const recipient = reports && reportsItem(reports, name);
  if (recipient) kItems.push(recipient);
  if (st?.agent?.stops_idle === false) {
    kItems.push({ dot: 'warn', text: 'its agent stays in memory when idle, so the agent\'s own updates may never find enough' });
    todo.push({ cmd: 'ouro service install --init sysv --min-mem-available-mb 250 --max-old-space-size 160 --worker-idle-minutes 10 --oom-score-adj 900', why: 'on the KVM: writes its start script again, with an idle stop; keep the lines you added to the old one' });
  }
  sec.push({ label: 'THE KVM', items: kItems });

  const adm = accessSection(name, access, { watchOnly: Boolean(access?.length) && watchOnly(mac, access[0].where) });
  if (signing) {
    const { fix, ...item } = signingItem(name, signing);
    adm.items.push(item);
    if (fix && !adm.todo.some((t) => t.cmd === fix.cmd)) adm.todo.push(fix);
  }
  if (adm.items.length) { sec.push({ label: 'KVM ACCESS', items: adm.items }); todo.push(...adm.todo); }
  const adminBlocked = adm.blocked || signingBlocked(signing);

  // the password gate
  const pItems = [];
  if (st) {
    const has = st.secrets?.mac;
    const auto = startup?.skip_boot_advice === true;
    if (auto) pItems.push({ dot: 'ok', text: 'FileVault off · automatic login is set for this account' });
    if (!has) { pItems.push({ dot: 'off', text: 'no password on the sitter: it never types' }); if (!auto) todo.push({ cmd: `housesitter secret ${name} mac-password`, why: 'then adopt again to seal it on the KVM' }); }
    else if (st.password === 'verified') pItems.push({ dot: 'ok', text: 'verified: our one supervised try reached the desktop' });
    else if (st.password === 'trial') pItems.push({ dot: 'warn', text: 'one supervised try is armed: restart the Mac and watch' });
    else { pItems.push({ dot: 'off', text: 'unverified, so never typed' }); if (!auto) todo.push({ cmd: `housesitter unlock ${name} --trial --why "<who asked>"`, why: 'arm one supervised try, then restart and watch' }); }
    const pr = st.prompt;
    const ls = st.lessons || pr?.lessons;
    if (ls) {
      const have = [['FileVault', ls.boot], ['lock screen', ls.lock], ['list of users', ls.grid]].filter(([, n]) => n).map(([k]) => k);
      pItems.push({ dot: ls.boot ? 'ok' : 'off', text: have.length ? `taught: ${have.join(' · ')}` : 'not taught any screen yet' });
    } else if (pr) {
      pItems.push({ dot: pr.taught ? 'ok' : 'off', text: pr.taught ? `taught the password prompt (${pr.taught} reference${pr.taught > 1 ? 's' : ''})` : 'not taught the password prompt yet' });
    }
    if (!auto && (ls ? !ls.boot : pr && !pr.taught)) todo.push({ cmd: `housesitter learn-prompt ${name} --i-see-the-field --filevault`, why: 'at the FileVault screen, during one restart you watch' });
    if ('lock_policy' in st) {
      const lp = st.lock_policy;
      pItems.push({ dot: lp ? 'ok' : 'off', text: lp === true ? 'lock screen: unlocks any lock screen it sees (unlock_lock_screen: true)' : lp === 'on_request' ? `lock screen: unlocks it when an agent asks (want-desktop)${st.desktop_wanted ? '; a request stands now' : ''}` : 'lock screen: stays locked unless you ask over SSH' });
      if ('restart_login' in st && lp !== true) pItems.push({ dot: st.restart_login ? 'ok' : 'off', text: st.restart_login ? 'login window after a restart: logs in once, by itself, after a minute' : 'login window after a restart: waits for you (it logs in only at a login screen it was taught, on a Mac that runs watch-kvm)' });
    }
  }
  if (st?.second_login) {
    const { state, text, fix } = st.second_login;
    pItems.push({ dot: ['open', 'ready', 'away'].includes(state) ? 'ok' : state === 'failed' ? 'warn' : 'off', text: `second login: ${text}` });
    if (fix && fix !== `housesitter doctor ${name}`) todo.push({ cmd: fix, why: 'so the second login opens after a restart' });
  }
  if (pItems.length) sec.push({ label: 'PASSWORD', items: pItems });

  // power and budgets
  const can = st?.can || {};
  const b = st?.budgets;
  const bItems = [];
  if (b) {
    const [u, uMax] = b.unlock_hour;
    const [ub, ubMax] = b.unlock_since_desktop;
    bItems.push({ dot: b.blocked ? 'warn' : 'ok', text: `unlock  ${Math.max(0, ubMax - ub)} of ${ubMax} tries left before it stops (resets at the desktop) · ${Math.max(0, uMax - u)} of ${uMax} left this hour${b.unlock_hour_frees_at ? (b.unlock_hour_frees_at - now < 60000 ? ' (one back within a minute)' : ` (one back at ${clock(b.unlock_hour_frees_at, now)})`) : ''}` });
    if (b.unlock_test_hour?.[0]) bItems.push({ dot: 'ok', text: `tests   ${Math.max(0, b.unlock_test_hour[1] - b.unlock_test_hour[0])} of ${b.unlock_test_hour[1]} attended-test unlocks left this hour (their own budget)` });
    if (b.blocked) bItems.push({ dot: 'warn', text: `stopped: ${b.blocked}` });
  }
  if (st) {
    if (can.plug || can.fingerbot) {
      const [c, cMax] = b?.cycles_day || [0, 3];
      const o = st.obs || {};
      const plug = o.plug_on != null ? ` · plug ${o.plug_on ? 'on' : 'OFF'}${o.watts != null ? `, ${Math.round(o.watts * 10) / 10} W` : ''}` : o.plug_error ? ` · plug NOT read: ${String(o.plug_error).slice(0, 40)}` : '';
      bItems.push({ dot: o.plug_error ? 'warn' : 'ok', text: `power   ${Math.max(0, cMax - c)} of ${cMax} cycles left today${plug} · only a desktop frozen 5 min, then 3 more looks, while nothing answers` });
    } else bItems.push({ dot: 'off', text: 'power   no plug: a frozen Mac is reported, never cycled' });
  }
  if (bItems.length) sec.push({ label: 'BUDGETS', items: bItems });

  // what happened
  const hItems = [];
  if (st?.incident) hItems.push({ dot: 'warn', text: `open since ${clock(st.incident.started, now)} (${age(now - st.incident.started)})${st.incident.notified_at ? ', and it told you' : ''}` });
  const li = st?.last_incident;
  // A restart's FileVault, unlocked by the boot watch, never becomes a rules incident, yet it is the night that went right:
  // show the newer of the two, so LAST INCIDENT and RECENT never disagree.
  const boots = (st?.recent || []).filter((e) => e.kind === 'unlock' && /FileVault/.test(e.result || '') && /^typed/.test(e.result || ''));
  const boot = boots.sort((a, b) => b.at - a.at)[0];
  if (boot && (!li || boot.at > (li.ended || li.started))) hItems.push({ dot: 'ok', text: `${clock(boot.at, now)}: a restart's FileVault, unlocked by the sitter; nobody was woken` });
  else if (li) hItems.push({ dot: 'ok', text: `${clock(li.started, now)} to ${clock(li.ended, now)}: ${li.actions?.length ? li.actions.map((a) => a.replace(/_/g, ' ')).join(', ') : 'it came back by itself'}${li.told_you ? '; it told you' : '; nobody was woken'}` });
  if (st && !hItems.length) hItems.push({ dot: 'ok', text: 'none seen by this sitter yet' });
  if (hItems.length) sec.push({ label: 'LAST INCIDENT', items: hItems });
  // Newest first, apart from the incident: a FileVault unlock after a boot is not an incident, and is often the best news.
  // The Mac's own watch hands its sends to the sitter's ledger as "posted by the Mac's watch (TEST): <title>, emailed".
  const fromMac = (e) => /^posted by the Mac's watch(?: \(TEST\))?: (.*?)(, emailed)?$/.exec(String(e.result || ''));
  const rItems = [...(st?.recent || [])].sort((a, b) => b.at - a.at).slice(0, 3).map((e) => {
    const m = fromMac(e);
    if (m) return { dot: null, text: `${clock(e.at, now)}  ${e.test ? 'TEST ' : ''}from the Mac's watch: ${m[1].replace(/^TEST: /, '')}${m[2] ? ', emailed' : ''}` };
    return { dot: null, text: `${clock(e.at, now)}  ${e.test ? 'TEST alert' : e.kind.replace(/_/g, ' ')}${e.result ? `: ${short(e.result)}` : ''}` };
  });
  if (rItems.length) sec.push({ label: 'RECENT', items: rItems });

  // alerts
  const aItems = [];
  if (mac.notify?.kind) aItems.push({ dot: 'ok', text: `Mac problems: ${mac.notify.kind}${mac.notify.email ? ` and email to ${mac.notify.email}` : ''} configured here` });
  else {
    aItems.push({ dot: 'warn', text: 'Mac problems: no destination in this config' });
    if (!mac.outbox?.gist || mac.kvm?.endpoints?.length) todo.push({ cmd: `housesitter adopt ${name} --notify ntfy`, why: 'a phone notification, no account needed' });
  }
  aItems.push(...kvmAlertItems(alerts, now));
  if (alerts.install) todo.push({ cmd: `housesitter watch-kvm ${name} --install`, why: 'on this Mac: check the KVM every minute and report silence' });
  for (const t of [tokenItem("the KVM's", st?.outbox_token, now, { cmd: `housesitter secret ${name} outbox-token --kvm`, why: "a GitHub token with gist scope that doesn't expire, sealed on the KVM" }),
    tokenItem("this Mac's", mac.outbox?.gist ? outboxToken : null, now, { cmd: 'gh auth refresh -s gist', why: `or remove outbox.token from ${name}'s config, and this Mac uses gh's own token` })].filter(Boolean)) {
    const { fix, ...item } = t;
    aItems.push(item);
    if (fix && item.dot !== 'ok') todo.push(fix);
  }
  sec.push({ label: 'ALERTS', items: aItems });

  // the screen, beside the picture
  const scr = [];
  if (st) {
    const ago = now - st.at;
    const every = (st.interval_sec || 60) * 1000;
    const late = ago > every * 2.5;
    scr.push(['THE SCREEN', '']);
    scr.push(['reads as', `${SCREEN[st.obs?.screen] || 'not read'}${st.obs?.eyes === 'frame' ? ' (from a decoded frame)' : ''}`]);
    if (st.prompt) scr.push(['taught prompt', st.prompt.visible ? `on the picture (${Math.round(st.prompt.match * 100)}%)` : 'not on the picture']);
    if (st.obs?.screen === 'desktop' || st.obs?.clock?.where === 'lock') {
      const c = st.obs.clock;
      const read = c?.text ? `: reads ${c.text.replace(/^.*?(\d{1,2}:\d{2}(?::\d{2})?(?:\s*[AP]M)?)\s*$/, '$1')}${c.where === 'lock' ? ' on the lock screen' : ''}, on the KVM's NPU${c.ms != null ? ` in ${c.ms} ms` : ''}` : '';
      const ticking = c?.where === 'lock' ? st.obs.lock_clock_ticking : st.obs.clock_ticking;
      scr.push(['clock', `${ticking === false ? 'NOT moving' : ticking ? 'moving' : 'not read yet'}${read}`]);
    }
    // Over the outbox the sitter publishes a steady copy only every beat_min (10 by default): an old look that arrived on that
    // schedule is not a missed look, but it is still not a current one.
    const beatMs = ((mac.outbox?.beat_min || 10) + 1) * 60000;
    const onSchedule = late && String(sit?.via || '').startsWith('outbox') && ago <= beatMs;
    scr.push(['looked', `${age(ago)} ago${onSchedule ? ' (the outbox copy came on schedule; not a current look)' : late ? ' (LATE: is the sitter running?)' : ''}`]);
    if (!late) scr.push(['next look', every - ago > 1000 ? `in ${age(every - ago)}` : 'due now']);
    const probeless = st.probes && !st.probes.health && !st.probes.watched_by && !st.probes.heartbeat;
    const beat = st.obs?.heartbeat_age_min;
    scr.push(['answers', st.obs?.answers === true ? (beat != null ? `yes: its heartbeat is ${beat} min old` : 'yes, on the network') : st.obs?.answers === false ? (beat != null ? `NO: its heartbeat is ${beat} min old` : 'NO') : probeless ? 'no probe set: "up" is a desktop whose clock moves' : 'the probe can\'t tell right now']);
  }
  if (kvm?.error) {
    todo.splice(0, todo.length, {
      cmd: `housesitter adopt ${name} --address <kvm ip>`,
      why: 'find its IP in your router’s client list, then check its Ethernet and power lights',
    });
  }
  return { name, glimpse: st?.glimpse || null, screen: scr, sections: sec, todo, sitter: st?.sitter, via: sit?.via, signing, adminBlocked, agentBlocked: replies?.dot === 'bad' };
}

export function renderDoctor(model, { color = false, now = Date.now(), hidePicture = false } = {}) {
  const p = painter(color);
  const out = [''];
  const head = wordmark(p);
  const tag = [p.dim('looks after the Mac your agents live on'), p.text(p.bold(model.name)) + p.dim(model.via ? `  via ${model.via}` : ''), p.dim(`${new Date(now).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' })}, ${clock(now, now)}`)];
  out.push(...beside(head.map((l) => `  ${l}`), color ? tag : [`  ${tag[1]}`], 4), '');
  const right = [];
  for (const [k, v] of model.screen) right.push(k === 'THE SCREEN' ? p.label(k) : `${p.dim(k.padEnd(16))}${p.text(v)}`);
  if (hidePicture) out.push(...right.map((l, i) => `  ${l}${i === 0 ? p.dim('   (picture hidden: --private)') : ''}`), '');
  else out.push(...beside(glimpse(p, model.glimpse, { title: 'what the KVM sees' }).map((l) => `  ${l}`), ['', ...right]), '');
  out.push(...rows(p, model.sections, { labelWidth: 16 }).map((l) => `  ${l}`));
  if (model.todo.length) {
    out.push('', `  ${p.label(model.todo.length === 1 ? 'ONE THING TO DO' : `${model.todo.length} THINGS TO DO`)}`);
    for (const t of model.todo) out.push(`  ${p.fg([255, 158, 100], '→')} ${p.text(t.cmd)}  ${p.dim(t.why)}`);
  }
  out.push('');
  // --private is for a screenshot or a screen share: email addresses lose all but their first letter.
  return hidePicture ? maskEmails(out.join('\n')) : out.join('\n');
}

export const maskEmails = (s) => String(s).replace(/([A-Za-z0-9])[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g, '$1…@$2');
