import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { iso, recordIncident, writeJson } from './recovery.mjs';

export const EVERY_MS = 5 * 60000;
export const BUDGET_MS = 30000; // starting osascript alone took 7 s on a Mac at load 350
export const fileOf = (state) => path.join(state, 'keychain-health.json');

// Status only. Disallow interaction before opening the login keychain; never query an item.
// Lock state belongs to a login session, so one without the desktop (0x10, SSH) says nothing about the desktop's keychain.
export const STATUS_SCRIPT = `
ObjC.import('Foundation');
ObjC.import('Security');
ObjC.bindFunction('SessionGetInfo', ['int', ['unsigned int', 'unsigned int*', 'unsigned int*']]);
ObjC.bindFunction('SecKeychainSetUserInteractionAllowed', ['int', ['bool']]);
ObjC.bindFunction('SecKeychainOpen', ['int', ['char*', 'id*']]);
ObjC.bindFunction('SecKeychainGetStatus', ['int', ['id', 'unsigned int*']]);
function run() {
  var session = Ref(), attributes = Ref();
  var code = $.SessionGetInfo(4294967295, session, attributes);
  if (code !== 0) return JSON.stringify({ osStatus: Number(code) });
  if (!(Number(attributes[0]) & 0x10)) return JSON.stringify({ desktop: false });
  code = $.SecKeychainSetUserInteractionAllowed(false);
  if (code !== 0) return JSON.stringify({ osStatus: Number(code) });
  var keychain = Ref(), status = Ref();
  var file = $.NSHomeDirectory().stringByAppendingPathComponent('Library/Keychains/login.keychain-db');
  code = $.SecKeychainOpen(file.fileSystemRepresentation, keychain);
  if (code === 0) code = $.SecKeychainGetStatus(keychain[0], status);
  return JSON.stringify(code === 0 ? { desktop: true, flags: Number(status[0]) } : { osStatus: Number(code) });
}`;

// Direct helpers only: no shell, stdin, inherited output or process tree. Resolve after close, not just after killing.
export function bounded(file, args, { timeoutMs = BUDGET_MS, maxOutput = 4096, spawnFn = spawn } = {}) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > BUDGET_MS) throw new Error('Invalid keychain observation budget');
  return new Promise((resolve) => {
    const child = spawnFn(file, args, { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, env: { ...process.env, LC_ALL: 'C' } });
    let stdout = '', timedOut = false, failed = false;
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
    child.stdout.on('data', (chunk) => {
      if (stdout.length + chunk.length > maxOutput) { failed = true; child.kill('SIGKILL'); }
      else stdout += chunk;
    });
    child.on('error', () => { failed = true; });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout, timedOut, failed }); });
  });
}

export function securityProcess(text) {
  const rows = String(text).split('\n').map((line) => /^\s*(\d+)\s+([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d+\s+\d\d:\d\d:\d\d\s+\d{4})\s+(\S+)\s*$/.exec(line))
    .filter((m) => m && m[3] === '/usr/sbin/securityd');
  return rows.length === 1 ? `${rows[0][1]}:${rows[0][2].replace(/\s+/g, ' ')}` : null;
}

export async function observe({ platform = process.platform, exec = bounded } = {}) {
  if (platform !== 'darwin') return { status: 'unknown', why: 'not macOS', process: null };
  const booted_at = Date.now() - os.uptime() * 1000;
  // One total budget, including process metadata. Never retain the process list or helper diagnostics.
  const started = Date.now();
  const ps = await exec('/bin/ps', ['-axo', 'pid=,lstart=,comm='], { timeoutMs: BUDGET_MS, maxOutput: 256 * 1024 });
  const process = ps.code === 0 && !ps.timedOut && !ps.failed ? securityProcess(ps.stdout) : null;
  const seen = { process, booted_at };
  const left = BUDGET_MS - (Date.now() - started);
  if (left <= 0) return { status: 'unknown', why: 'status check timed out', ...seen };
  const r = await exec('/usr/bin/osascript', ['-l', 'JavaScript', '-e', STATUS_SCRIPT], { timeoutMs: left });
  if (r.timedOut) return { status: 'unknown', why: 'status check timed out', ...seen };
  if (r.code !== 0 || r.failed) return { status: 'unknown', why: 'status helper failed', ...seen };
  let metadata;
  try { metadata = JSON.parse(r.stdout); } catch { return { status: 'unknown', why: 'invalid status metadata', ...seen }; }
  if (Number.isInteger(metadata?.osStatus) && metadata.osStatus !== 0) return { status: 'unknown', why: `status API returned ${metadata.osStatus}`, ...seen };
  if (metadata?.desktop === false) return { status: 'unknown', why: 'this session is not the desktop login', elsewhere: true, ...seen };
  if (metadata?.desktop !== true || !Number.isInteger(metadata.flags) || metadata.flags < 0 || metadata.flags > 7) return { status: 'unknown', why: 'invalid status metadata', ...seen };
  return { status: metadata.flags & 1 ? 'unlocked' : 'locked', ...seen };
}

export function renderHealth(current) {
  if (current?.elsewhere) return `login keychain: this session, for example over SSH, can't read the desktop login's. ${current.checked_at ? `Last reading there: ${renderHealth({ ...current, elsewhere: false }).replace('login keychain: ', '')}` : 'No scheduled check has read it yet.'}`;
  if (current?.failed) return `login keychain: could not check now (${current.failed}).${current.checked_at ? ` Last reading: ${renderHealth({ ...current, failed: undefined }).replace('login keychain: ', '')}` : ''}`;
  if (current?.why === 'not macOS') return 'login keychain: not checked (not macOS)';
  if (!current?.checked_at) return `login keychain: not checked${current?.why ? ` (${current.why})` : ''}`;
  const when = `checked ${current.checked_at}`;
  const changed = current.process_changed_at ? ` Securityd's process changed between observations; first noticed ${current.process_changed_at}.` : '';
  if (current.status === 'locked') return `login keychain: locked (${when}).${changed} Sign-in failures may be caused by the keychain; this does not prove a revoked sign-in. Don't sign in again based on this symptom. Housesitter changed nothing.`;
  if (current.status === 'unlocked') return `login keychain: unlocked (${when}); status API answered. This does not verify sign-ins.`;
  return `login keychain: unknown (${when}; ${current.why}).${changed} A keychain that does not answer can make sign-ins look broken, so check it before signing in again.${current.episode ? ` Incident ${current.episode.id} remains unresolved; a continued lock is not confirmed.` : ''}`;
}

function readState(state) {
  const file = fileOf(state);
  if (!fs.existsSync(file)) return {};
  // Corrupt state must not silently reset incident identity.
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function saveJson(file, value) {
  const tmp = `${file}.${randomUUID()}.new`;
  try { writeJson(tmp, value); fs.renameSync(tmp, file); }
  finally { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); }
}

function publishCause(state, current) {
  const file = path.join(state, 'prompt-causes.json');
  const before = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { causes: [] };
  if (!Array.isArray(before.causes)) throw new Error('Invalid prompt cause metadata');
  const episode = current.episode || current.recovered;
  const causes = before.causes.filter((c) => c.key !== 'login-keychain');
  if (episode) causes.push({ key: 'login-keychain', episode: episode.id, status: current.episode ? current.status === 'locked' ? 'active' : 'unknown' : 'recovered', inboundKey: `${episode.id}:incident`, windows: [] });
  saveJson(file, { ...before, causes });
}

// Unknown samples neither close nor split an episode. These times date observations, never a lock or crash.
export function advance(before, sample, now) {
  if (!['locked', 'unlocked', 'unknown'].includes(sample.status)) throw new Error('Invalid keychain status');
  const checked_at = iso(now);
  const rebooted = sample.booted_at !== undefined && Date.parse(before.checked_at) < sample.booted_at;
  const changed = !rebooted && before.process && sample.process && before.process !== sample.process;
  const next = {
    ...before, checked_at, status: sample.status,
    why: sample.status === 'unknown' ? sample.why || 'status unavailable' : undefined,
    process: sample.process || (rebooted ? null : before.process) || null,
    process_changed_at: changed ? checked_at : rebooted || sample.status === 'unlocked' ? undefined : before.process_changed_at,
    pending: [...(before.pending || [])],
  };
  if (sample.status === 'locked' && !before.episode) {
    next.episode = { id: `login-keychain:${checked_at}:${randomUUID()}`, first_observed_at: checked_at };
    next.recovered = null;
    next.pending.push({ id: next.episode.id, phase: 'incident', text: renderHealth(next) });
  } else if (sample.status === 'unlocked' && before.episode) {
    next.pending.push({ id: before.episode.id, phase: 'recovery', text: `Login keychain status answered unlocked at ${checked_at}; incident ${before.episode.id} recovered. This does not verify sign-ins. Housesitter changed nothing.` });
    next.episode = null;
    next.recovered = { ...before.episode, observed_at: checked_at };
  }
  return next;
}

export async function pass({ state, now = Date.now(), check = observe, tell = null, deliver = tell !== null, force = false } = {}) {
  fs.mkdirSync(state, { recursive: true });
  // Publish a unique claim before looking for others, as peer-watch does. A dead observer cannot block later checks.
  const lock = path.join(state, `keychain-health.${process.pid}.${randomUUID()}.lock`);
  fs.writeFileSync(lock, '', { flag: 'wx', mode: 0o600 });
  try {
    for (const file of fs.readdirSync(state)) {
      const match = /^keychain-health\.([1-9]\d*)\.[0-9a-f-]{36}\.lock$/.exec(file);
      if (!match || path.join(state, file) === lock) continue;
      const claim = path.join(state, file), stat = fs.statSync(claim, { throwIfNoEntry: false });
      if (!stat) continue;
      // Its PID may since have gone to another program.
      const owner = spawnSync('/bin/ps', ['-p', match[1], '-o', 'lstart='], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' }, timeout: BUDGET_MS });
      if (owner.error) throw owner.error;
      if (owner.status === 1 || Date.parse(owner.stdout.trim()) > stat.mtimeMs) { fs.rmSync(claim, { force: true }); continue; }
      throw new Error('Another keychain observation holds the state lock; try housesitter doctor again after it ends');
    }
    const before = readState(state);
    let next = before;
    if (force || !before.checked_at || now - Date.parse(before.checked_at) >= EVERY_MS) {
      const sample = await check();
      if (sample.elsewhere) return { status: 'unknown', ...before, pending: before.pending || [], elsewhere: true };
      next = advance(before, sample, now);
      if (force && sample.status === 'unknown') return next; // doctor's own failure, perhaps before it could tell which session this is
      saveJson(fileOf(state), next);
      for (const event of next.pending.filter((p) => !(before.pending || []).some((b) => b.id === p.id && b.phase === p.phase))) {
        recordIncident(state, { at: next.checked_at, kind: 'login-keychain', id: event.id, phase: event.phase, status: next.status });
      }
    }
    publishCause(state, next);
    if (deliver && next.pending?.length && !tell) throw new Error('Keychain notice remains pending: durable incident admission adapter is unavailable');
    if (tell) {
      const keyOf = (event) => `${event.id}:${event.phase}`, held = new Map();
      for (let event; (event = next.pending?.find((p) => !held.has(keyOf(p))));) {
        const inboundKey = keyOf(event);
        const result = await tell(event.text, { incident: { id: event.id, phase: event.phase }, actionable: true, inboundKey, logged: `keychain ${event.phase} (content not kept)` });
        // Two refusals are about this key alone, and waiting on them would hold every later notice. Settled: it can never be sent,
        // since its incident has recovered or already had a notice, so it is dropped. Held alone: it belongs to another recipient,
        // who may come back, so it is kept and the later ones go first. Any other failure keeps its place and is tried again.
        const settled = result?.ok === false && result.settled === true;
        if (!settled && (result?.ok !== true || result.admitted !== true || result.inboundKey !== inboundKey)) {
          const error = new Error(`Keychain ${event.phase} notice was not accepted: ${result?.error || 'durable admission was not confirmed'}`);
          if (result?.ok !== false || result.heldAlone !== true) throw error;
          held.set(inboundKey, error);
          continue;
        }
        // Once a recovery is told, its held incident would only say the keychain is locked when it isn't.
        const over = !settled && event.phase === 'recovery';
        next = { ...next, pending: next.pending.filter((p) => p !== event && !(over && p.id === event.id)) };
        saveJson(fileOf(state), next);
      }
      if (next.pending?.length) throw held.get(keyOf(next.pending[0]));
    }
    return next;
  } finally {
    fs.unlinkSync(lock);
  }
}

export const readHealth = (state) => readState(state);

// Doctor's answer when the check itself fails: why, with the last reading if that can be read.
export function unchecked(state, why) {
  let last = {};
  try { last = readState(state); } catch { /* why already says so */ }
  return { status: 'unknown', ...last, pending: last.pending || [], failed: why };
}
