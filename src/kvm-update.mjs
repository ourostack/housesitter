// `housesitter update-kvm [mac]`: a KVM gets this release's sitter, page and plugin. The hourly deploy job runs it for every
// KVM this Mac holds the root key of. device/kvm-update.py does the work on the KVM: it waits while the sitter is unlocking,
// power-cycling or in setup mode, and puts the old files back if the new sitter doesn't take a look.
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { RELEASE, RESTART } from './adopt.mjs';
import { pluginItem, pluginProblem, readKvmPlugin, updateKvmPlugin } from './kvm-plugin.mjs';
import { tail } from './fleet-run.mjs';
import { DIR } from './sitter.mjs';

const DEVICE = path.join(import.meta.dirname, '..', 'device');
// What only adopt installs, where each KVM keeps it. update-kvm says when one is old.
const ADOPTS = { '/etc/init.d/S99housesitter': 'S99housesitter', '/etc/systemd/system/housesitter.service': 'housesitter.service', 'npu/clock.rknn': 'npu/clock.rknn', 'npu/lock-clock.rknn': 'npu/lock-clock.rknn' };
export const UPDATE_COMMAND = 'python3 -IB -';
// The restart, the first look and going back can each take minutes on a KVM.
export const SSH_TIMEOUT_MS = 30 * 60000;
const DAY_MS = 86400000;

const cmp = (a, b) => { const [x, y] = [a, b].map((v) => String(v).split('.').map(Number)); for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0); return 0; };

const sha = (data) => createHash('sha256').update(data).digest('hex');

export function bundle() {
  const names = ['sitter.py', 'page.py', ...fs.readdirSync(path.join(DEVICE, 'page'), { recursive: true }).map((f) => `page/${f}`).filter((f) => path.extname(f)).sort()];
  const contents = Object.fromEntries(names.map((f) => [f, fs.readFileSync(path.join(DEVICE, f))]));
  return {
    want: { release: RELEASE, sitter: contents['sitter.py'].toString('utf8').match(/^VERSION = "([\d.]+)"/m)[1], files: Object.fromEntries(names.map((f) => [f, sha(contents[f])])), adopt: Object.fromEntries(Object.entries(ADOPTS).map(([at, f]) => [at, sha(fs.readFileSync(path.join(DEVICE, f)))])) },
    contents: Object.fromEntries(names.map((f) => [f, contents[f].toString('base64')])),
  };
}

// JSON in a string literal of its own, so true, false and null reach Python as themselves.
const call = (home, want, more = '') => `${fs.readFileSync(path.join(DEVICE, 'kvm-update.py'), 'utf8')}\nmain(${JSON.stringify(home)}, json.loads(${JSON.stringify(JSON.stringify(want))})${more})\n`;

function lastError(text) {
  // Scrub the whole error before taking its last line: a key can span several lines.
  const safe = tail(String(text || '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\|$)/g, '')
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')
    .replace(/(["']?\b[A-Za-z0-9_-]*(?:token|secret|password|passwd|api[-_]?key|auth[-_]?key|authorization)[A-Za-z0-9_-]*["']?[ \t]*[:=][ \t]*)(?!["'])[^\r\n]+(?:\r?\n[\s\S]+)$/gi, '$1[redacted]')
    .replace(/(["']?\b[A-Za-z0-9_-]*(?:token|secret|password|passwd|api[-_]?key|auth[-_]?key|authorization)[A-Za-z0-9_-]*["']?[ \t]*[:=][ \t]*)(?:"(?:\\[\s\S]|[^"\\])*(?:"|\\?$)|'(?:\\[\s\S]|[^'\\])*(?:'|\\?$)|(?:Basic|Bearer)[ \t]+\S+|\S+)/gi, '$1[redacted]'),
  { lines: Infinity, chars: Infinity })
    .replace(/(["']?\bauthorization["']?[ \t]*[:=][ \t]*)[^\r\n]+/gi, '$1[redacted]')
    .replace(/\b(?:ssh-(?:rsa|ed25519)|ecdsa-sha2-\S+)[ \t]+\S+(?:[ \t]+[^\r\n]*)?/g, '[redacted]')
    .replace(/((?:\bconnect to host|\bresolve hostname|\bConnection to)[ \t]+)[^\s:]+/gi, '$1[redacted]')
    .replace(/(["'])(?:[A-Za-z]:[\\/]|~?\/)[^\r\n]*?\1/g, '[redacted]')
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s]+/gi, '[redacted]')
    .replace(/\S+@\S+/g, '[redacted]')
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '[redacted]')
    .replace(/\[?(?:[a-f\d]{0,4}:){2,}[a-f\d:.]+(?:%[\w.-]+)?\]?/gi, '[redacted]')
    .replace(/\b(?:[a-z\d_-]+\.)+[a-z]{2,}\b/gi, '[redacted]')
    .replace(/(?:[A-Za-z]:[\\/]|~?\/)[^\s"']+/g, '[redacted]')
    .replace(/\b[A-Za-z0-9_+/=-]{32,}\b/g, '[redacted]');
  return safe.trim().split('\n').at(-1).replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 300) || 'no error text';
}

async function ask(ssh, script) {
  let r;
  try { r = await ssh(UPDATE_COMMAND, script); }
  catch (e) { r = { status: e?.status ?? e?.code, stderr: e?.stderr || e?.message }; }
  if (r?.status !== 0) {
    const status = Number.isInteger(r?.status) ? r.status : null;
    return { state: 'unknown', unreached: status === 255, sshStatus: status, error: `${status === null ? 'SSH ended without an exit status' : `SSH exited ${status}`}: ${lastError(r?.stderr || r?.error?.message)}` };
  }
  try {
    const answer = JSON.parse(r.stdout);
    if (!answer || typeof answer !== 'object' || Array.isArray(answer) || typeof answer.state !== 'string') throw new Error();
    return answer;
  } catch { return { state: 'unknown', error: 'the answer could not be read' }; }
}

// What `status` says. With no root here, the sitter's own status still gives its version; an equal one proves nothing,
// because a sitter can change without a new version.
export async function readKvmSitter(ssh, status, { home = DIR, b = bundle() } = {}) {
  const r = ssh ? await ask(ssh, call(home, b.want)) : { state: 'unknown' };
  if (r.state === 'unknown' && status?.sitter && cmp(status.sitter, b.want.sitter) < 0) return { state: 'behind', version: status.sitter, bundled: b.want.release };
  return { ...r, version: r.version ?? status?.sitter ?? null, bundled: b.want.release };
}

const parts = (files) => { const p = [files.some((f) => f.startsWith('/')) && 'start script', files.some((f) => !f.startsWith('/')) && 'clock models'].filter(Boolean); return `${p.join(' and ')} ${p.at(-1) === 'start script' ? 'is' : 'are'}`; };

export function sitterItem(s, name) {
  const what = `Sitter: ${s.version || 'version unknown'}`;
  if (s.state === 'missing') return { dot: 'off', text: `Sitter: not installed; housesitter adopt ${name}` };
  if (s.state === 'newer') return { dot: 'ok', text: `${what}, newer than this Mac's release ${s.bundled}` };
  if (s.state === 'current' && s.adopt) return { dot: 'warn', text: `${what}, up to date with release ${s.bundled}, but its ${parts(s.adopt)} not; housesitter adopt ${name}` };
  if (s.state === 'current') return { dot: 'ok', text: `${what}, up to date with release ${s.bundled}` };
  if (s.state !== 'behind') return { dot: 'off', text: `${what}; whether it's up to date needs a Mac with the KVM's root key` };
  return { dot: 'warn', text: `${what} is behind release ${s.bundled}${s.rollback ? ', waiting to put the old one back after the new sitter took no look' : s.failed && !s.changed?.length ? ', and its sitter took no look after a restart' : s.failed ? ', which was tried and put back because its sitter took no look' : ''}; update with housesitter update-kvm ${name}` };
}

export async function updateKvm({ name, ssh, dryRun = false, retry = true, home = DIR, restart = RESTART, proc = '/proc', wait = 240, b = bundle() }) {
  let sitter = await ask(ssh, call(home, b.want));
  if (sitter.state === 'behind' && !dryRun && (retry || !sitter.failed || sitter.rollback)) {
    const asked = await ask(ssh, call(home, b.want, `, json.loads(${JSON.stringify(JSON.stringify(b.contents))}), ${JSON.stringify(restart)}, ${retry ? 'True' : 'False'}, ${JSON.stringify(proc)}, ${Number(wait)}`));
    // A dropped connection says nothing about what the KVM did, so look again.
    sitter = asked;
    if (asked.state === 'unknown' && !asked.problem) {
      const read = await ask(ssh, call(home, b.want));
      if (read.state !== 'unknown') {
        sitter = ['current', 'newer'].includes(read.state) ? read : {
          ...read, error: asked.error, ...('sshStatus' in asked ? { sshStatus: asked.sshStatus } : {}),
        };
      }
    }
  }
  const reached = !sitter.unreached && sitter.state !== 'missing';
  const tools = !reached ? null : dryRun ? { plugin: await readKvmPlugin(ssh) } : await updateKvmPlugin({ name, deps: { ssh } });
  const plugin = tools?.plugin ?? null;
  return { name, ...said({ name, sitter, tools, dryRun, release: b.want.release }), release: b.want.release, tried: (sitter.failed_sitter || b.want.files['sitter.py']).slice(0, 12), sitter, plugin };
}

// `whys` has a reason for each part that isn't up to date, so news about one never repeats the other's.
function said({ name, sitter: s, tools, dryRun, release }) {
  if (s.unreached) return { ok: false, later: true, whys: { sitter: 'unreached' }, text: `${name}'s KVM did not answer over SSH, so it was not updated${s.error ? ` (${s.error})` : ''}. To try again: housesitter update-kvm ${name}` };
  if (s.state === 'missing') return { ok: false, later: false, whys: { sitter: 'missing' }, text: `${name}'s KVM has no sitter${s.error ? ` (${s.error})` : ''}. Run housesitter adopt ${name}` };
  const L = [];
  release = s.failed_release || release;
  const whys = {}, again = `. To try again: housesitter update-kvm ${name}`, diagnostic = s.error ? ` (${s.error})` : '';
  if (s.problem === 'look') { whys.sitter = 'look'; L.push(`release ${release}'s sitter took no look after its restart, so the old one was put back${s.back ? ' and is looking again' : `, but its look could not be confirmed. Check it now: housesitter doctor ${name}`}${diagnostic}${again}`); }
  else if (s.rollback) { whys.sitter = 'look'; L.push(`release ${release}'s sitter took no look; waiting to put the old one back: ${s.waiting || 'the rollback was interrupted'}${diagnostic}${again}`); }
  else if (s.waiting) { whys.sitter = 'waiting'; L.push(`its sitter was not updated yet: ${s.waiting}${diagnostic}${again}`); }
  else if (s.problem === 'restart' || (s.failed && s.state === 'behind' && !s.changed.length && !dryRun)) { whys.sitter = 'look'; L.push(`release ${release}'s sitter is on it, but took no look after a restart. Check it now: housesitter doctor ${name}${diagnostic}${again}`); }
  else if (s.failed && s.state === 'behind' && !dryRun) { whys.sitter = 'look'; L.push(`release ${release}'s sitter was tried before and put back, because it took no look${diagnostic}${again}`); }
  else if (s.updated) L.push(`its sitter and page are now release ${release}'s${s.restarted ? ', and the restarted sitter has taken a look' : '; nothing needed a restart'}`);
  else if (s.state === 'current') L.push(`its sitter is up to date with release ${release}`);
  else if (s.state === 'newer') L.push(`its sitter is newer than this Mac's release ${release}, so it stays`);
  else if (s.state === 'behind' && dryRun) L.push(`its sitter and page would be updated to release ${release} (${s.changed.join(', ') || 'a restart'})`);
  else { whys.sitter = `failed ${s.problem || (s.error ? 'sshStatus' in s ? `SSH ${s.sshStatus}` : 'answer' : '')}`; L.push(`its sitter could not be updated${s.error || s.problem ? ` (${s.error || s.problem})` : ''}${again}`); }
  if (s.adopt && s.state !== 'newer') { whys.adopt = s.adopt.join(' '); L.push(`its ${parts(s.adopt)} older than release ${release}, and only adopt replaces that: housesitter adopt ${name}`); }
  const p = tools?.plugin;
  if (p && p.state !== 'missing') {
    if (pluginProblem(p) && !dryRun) whys.plugin = `${p.state} ${p.problem || p.reason || ''}${p.reason === 'ssh' ? ` ${p.sshStatus}` : ''}`;
    L.push(whys.plugin ? tools.detail : pluginItem(p, name).text);
  }
  const bad = Object.values(whys);
  return { ok: !bad.length, later: bad.length > 0 && bad.every((w) => w === 'waiting'), whys, text: `${name}'s KVM: ${L.join('. ')}` };
}

// The job's word to its agent: once for each failure, and for a KVM that has kept it waiting for a day. `before` is
// { [mac]: { told: { [part]: why }, since } }.
export async function tellOfUpdates(results, before, tell, now = Date.now(), log = () => {}, save = () => {}) {
  const next = { ...before };
  for (const r of results) {
    const was = next[r.name] || {}, waits = ['waiting', 'unreached'].includes(r.whys.sitter), since = waits ? was.since ?? now : null;
    // The same failure is not news in the next release; another sitter that didn't work is.
    const due = Object.entries(r.whys).filter(([part]) => part !== 'sitter' || !waits || now - since >= DAY_MS).map(([part, why]) => [part, why === 'look' ? `look ${r.tried}` : why]);
    // A KVM that didn't answer says nothing about what was wrong with its other parts.
    let pluginNotices = (was.pluginNotices || []).map((entry) => ({ ...entry, pending: { ...entry.pending } }));
    let pluginReceipt = was.pluginReceipt;
    const told = Object.fromEntries(Object.entries(was.told || {}).filter(([part]) => part === 'sitter' || part in r.whys || (part === 'plugin' && pluginNotices.some((entry) => !entry.closed)) || r.sitter?.state === 'unknown' || r.whys.sitter === 'unreached'));
    let recipients = [...(was.sitterRecipients || [])];
    let recovered = [...(was.recoveredRecipients || [])];
    const notified = new Set();
    const notice = `${r.text}.${waits && now - since >= DAY_MS ? ' It has waited a day.' : ''}`;
    const remember = () => {
      if (since === null && !Object.keys(told).length && !pluginNotices.length) delete next[r.name];
      else next[r.name] = { told, since, ...(recipients.length ? { sitterRecipients: [...new Set(recipients)] } : {}), ...(recovered.length ? { recoveredRecipients: [...new Set(recovered)] } : {}), ...(pluginNotices.length ? { pluginNotices } : {}), ...(told.plugin && pluginReceipt ? { pluginReceipt } : {}) };
    };
    const sender = (to) => to === tell.recipient ? tell : tell.forRecipient?.(to);
    const rememberSitterRecipient = (to) => {
      if (!recipients.includes(to)) recipients.push(to);
      recovered = recovered.filter((recipient) => recipient !== to);
    };
    for (const entry of pluginNotices) {
      const send = sender(entry.to);
      for (const [identity, pending] of Object.entries(entry.pending)) {
        const { key, parts, previous, priorPluginReceipt, primary } = pending;
        if (!pending.accepted && !send?.received?.(key)) continue;
        entry.pending[identity] = { ...pending, accepted: true };
        entry.heard = true;
        if ('sitter' in parts && !pending.sitterSettled) {
          rememberSitterRecipient(entry.to);
          if (r.sitter?.state === 'current' && !r.whys.sitter) {
            told.sitter ||= parts.sitter;
            entry.pending[identity].sitterSettled = true;
          }
        }
        if (!primary && entry.to !== tell.recipient) {
          if (entry.closed && (!('sitter' in parts) || entry.pending[identity].sitterSettled)) delete entry.pending[identity];
          continue;
        }
        delete entry.pending[identity];
        for (const [part, why] of Object.entries(parts)) {
          if (part === 'plugin' && (entry.closed || pluginReceipt !== priorPluginReceipt)) continue;
          if (told[part] !== previous[part]) continue;
          if (due.some(([current, reason]) => current === part && reason === why)
              || (part === 'sitter' && r.sitter?.state === 'current')) {
            told[part] = why;
            if (part === 'plugin') pluginReceipt = key;
          }
        }
        pluginNotices = pluginNotices.filter((entry) => !entry.recovered || Object.keys(entry.pending).length);
      }
    }
    const needsNotice = due.some(([part, why]) => told[part] !== why);
    const sendFailure = async (send, recipient, primary = true) => {
      if (!r.whys.plugin || !recipient) return send(notice);
      let entry = pluginNotices.find((row) => row.to === recipient && !row.closed);
      if (!entry) {
        entry = { to: recipient, id: randomUUID(), pending: {} };
        pluginNotices.push(entry);
      }
      const parts = Object.fromEntries(due);
      const previous = Object.fromEntries(due.map(([part]) => [part, told[part]]));
      const identity = JSON.stringify([parts, previous, pluginReceipt, primary]);
      const { key: inboundKey } = entry.pending[identity] ??= { key: `housesitter-plugin-failure:${randomUUID()}`, parts, previous, priorPluginReceipt: pluginReceipt, primary };
      remember();
      save(next); // A receipt can arrive after this job stopped waiting.
      const sent = await send(notice, { inboundKey });
      if (sent.ok) {
        entry.heard = true;
        if (primary) {
          delete entry.pending[identity];
          Object.assign(told, parts);
          pluginReceipt = inboundKey;
        } else entry.pending[identity].accepted = true;
        if ('sitter' in parts) rememberSitterRecipient(recipient);
        remember();
        save(next);
      }
      return sent;
    };
    if (due.some(([part]) => part === 'sitter')) {
      const pending = [];
      for (const recipient of recovered) {
        if ((await sendFailure(tell.forRecipient(recipient), recipient, recipient === tell.recipient)).ok) {
          if (!recipients.includes(recipient)) recipients.push(recipient);
          notified.add(recipient);
        }
        else pending.push(recipient);
      }
      recovered = pending;
    }
    if (told.sitter && r.sitter?.state === 'current' && !r.whys.sitter) {
      const text = `${r.name}'s KVM: its sitter is up to date again with release ${r.release}.`;
      const pending = [];
      // Old records did not say who heard the failure. Never guess a recipient for them.
      for (const recipient of recipients.length ? recipients : tell.recipient ? [] : [undefined]) {
        const send = recipient && tell.forRecipient ? tell.forRecipient(recipient) : tell;
        if (!(await send(text)).ok) pending.push(recipient);
        else if (recipient) recovered.push(recipient);
      }
      recipients = pending.filter(Boolean);
      if (!pending.length) {
        delete told.sitter;
        recovered = [];
        try { log(text); } catch { /* the log is a courtesy */ }
      }
    }
    if (r.plugin?.state === 'current' && !pluginProblem(r.plugin)) {
      delete told.plugin;
      pluginReceipt = undefined;
      if (pluginNotices.some((entry) => !entry.closed)) {
        for (const entry of pluginNotices) entry.closed = true;
        remember();
        save(next);
      }
      const text = `${r.name}'s KVM: its Housesitter plugin is up to date again at ${r.plugin.installed}.`;
      let delivered = false;
      for (const entry of pluginNotices) {
        if (entry.recovered) continue;
        const send = sender(entry.to);
        if (!send) continue;
        if (!entry.heard) {
          if (!send.received || !Object.keys(entry.pending).length) pluginNotices = pluginNotices.filter((row) => row !== entry);
          continue;
        }
        const inboundKey = `housesitter-plugin-recovery:${entry.id}`;
        if (send.received?.(inboundKey) || (await send(text, { inboundKey })).ok) {
          entry.recovered = true;
          entry.pending = Object.fromEntries(Object.entries(entry.pending).filter(([, pending]) => 'sitter' in pending.parts && !pending.sitterSettled));
          if (!Object.keys(entry.pending).length) pluginNotices = pluginNotices.filter((row) => row !== entry);
          delivered = true;
          remember();
          save(next);
        }
      }
      if (delivered) {
        try { log(text); } catch { /* the log is a courtesy */ }
      }
    }
    if (needsNotice) {
      const t = tell.recipient && notified.has(tell.recipient) ? { ok: true } : await sendFailure(tell, tell.recipient);
      if (t.ok) {
        Object.assign(told, Object.fromEntries(due));
        if (due.some(([part]) => part === 'sitter') && tell.recipient) {
          rememberSitterRecipient(tell.recipient);
        }
      }
    }
    remember();
  }
  return next;
}
