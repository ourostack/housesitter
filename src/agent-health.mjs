// Do the launchd agents Housesitter owns really run? launchd starts every one of them at login and on its schedule, so
// its own record of the last run is the proof: loaded, started, and exited 0 (a KeepAlive job: running now). Never a file
// one of them wrote. The heartbeat, the OS-update job and the KVM watch each ask, so each is checked by the others. All of
// them run from one release: if that cannot load at all, the deploy says so, and after a restart the KVM's sitter does.
import fs from 'node:fs';
import childProcess from 'node:child_process';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { configPath, loadConfig } from './config.mjs';
import { rateLimitPath } from './fleet-run.mjs';
import { CLEANERS, iso, readJson, run, writeJson } from './recovery.mjs';

export const EVERY_MS = 5 * 60000;
export const FLEET_LIMIT_MS = 30 * 60000;
const OURS = /^bot\.ouro\.(housesitter|shepherd)/; // the jobs housesitter deploy moves between releases
export const SHEPHERD = 'bot.ouro.shepherd';
const ADDS_SHEPHERD = 'bot.ouro.housesitter.deploy-housesitter';
const fileOf = (dir) => path.join(dir, 'agents.json');

// `launchctl print gui/<uid>/<label>`, and `launchctl print-disabled gui/<uid>`.
export function parseAgent(text) {
  const s = String(text || '');
  const num = (k) => { const m = s.match(new RegExp(`^\\t${k} = (-?\\d+)`, 'm')); return m ? Number(m[1]) : null; };
  return { loaded: /^\tstate = /m.test(s), running: /^\tstate = running/m.test(s), starting: /^\tstate = xpcproxy/m.test(s), pid: num('pid'), runs: num('runs') ?? 0, exit: num('last exit code'),
    held_start: s.match(/^\s*pended nondemand spawn = (.+)$/m)?.[1] ?? null }; // launchd owes it a start and is holding it until the login finishes
}

// One agent's answer: { label, state: ok | off | failing, why, runs }. Off is switched off in the config or with launchctl:
// shown with which, and never reported. A run's exit code says whether the job ran, not what it found (see bin's exit).
export function judgeAgent({ label, held, disabled, keepAlive, a }) {
  const row = (state, why, more = {}) => ({ label, state, why, runs: a.runs ?? null, ...more });
  if (held || disabled) return row('off', held ? 'config' : 'launchctl');
  if (!a.loaded) return row('failing', 'not loaded');
  if (a.busy) return row('ok', 'busy with a run; not checked yet');
  // launchd has made the process and the program is not up yet: minutes, on a Mac with too much to do at login.
  if (a.starting && (keepAlive || a.exit === null)) return row('failing', 'launchd is still starting it', { no_answer: true });
  if (keepAlive) return a.running ? row('ok', `running (pid ${a.pid})`) : row('failing', 'it should be running all the time, and is not');
  if (!a.runs) return row('failing', 'loaded, but it did not start');
  // While a run is under way, launchd still shows how the one before it ended.
  if (a.exit) return row('failing', `its last run exited ${a.exit}`, { bad_run: true });
  if (a.running) return row('ok', `running (pid ${a.pid})`);
  return a.exit === 0 ? row('ok', 'its last run exited 0') : row('failing', 'its last run was stopped by a signal', { bad_run: true });
}

export async function checkAgents({ home = os.homedir(), uid = process.getuid(), launchctl = (a) => run('/bin/launchctl', a), held = loadConfig().launchd_disabled, config = configPath(), now = Date.now(), only = null } = {}) {
  const dir = path.join(home, 'Library', 'LaunchAgents');
  const labels = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => OURS.test(f) && f.endsWith('.plist')).map((f) => f.slice(0, -6)).filter((l) => !only || only.includes(l)).sort() : [];
  // A Mac that updates Housesitter by itself has Shepherd too (shepherd-job.mjs), so its absence is a failure as well.
  const lacksShepherd = !labels.includes(SHEPHERD) && (!only || only.includes(SHEPHERD)) && fs.existsSync(path.join(dir, `${ADDS_SHEPHERD}.plist`));
  const off = String((await launchctl(['print-disabled', `gui/${uid}`])).stdout || '');
  const switchedOff = (label) => ({ held: Array.isArray(held) && held.includes(label), disabled: off.includes(`"${label}" => disabled`) });
  const out = [];
  for (const label of labels) {
    const r = await launchctl(['print', `gui/${uid}/${label}`]);
    const text = fs.readFileSync(path.join(dir, `${label}.plist`), 'utf8');
    let agent = judgeAgent({
      label, ...switchedOff(label),
      keepAlive: /<key>KeepAlive<\/key>\s*<true\/>/.test(text),
      a: r.code === 0 ? parseAgent(r.stdout) : { loaded: false },
    });
    if (label === 'bot.ouro.housesitter.fleet-run' && agent.state === 'ok') {
      const limit = readJson(rateLimitPath(path.dirname(config)), {});
      if (Number.isFinite(limit.since) && Number.isFinite(limit.retry_at) && now - limit.since >= FLEET_LIMIT_MS) {
        agent = { ...agent, state: 'failing', kind: 'rate-limit', why: `GitHub's rate limit has prevented fleet reads since ${new Date(limit.since).toISOString()}; retry after ${new Date(limit.retry_at).toISOString()}` };
      }
    }
    out.push({ log: text.match(/<key>StandardErrorPath<\/key>\s*<string>([^<]+)/)?.[1] ?? null, ...agent });
  }
  if (lacksShepherd) {
    const look = async (label) => { const r = await launchctl(['print', `gui/${uid}/${label}`]); return r.code === 0 ? parseAgent(r.stdout) : { loaded: false }; };
    const a = await look(SHEPHERD); // one can run without its file here
    const row = judgeAgent({ label: SHEPHERD, ...switchedOff(SHEPHERD), keepAlive: true, a });
    const adding = !a.loaded && row.state !== 'off' && (await look(ADDS_SHEPHERD)).running;
    out.push({ log: null, ...row, ...(a.loaded || row.state === 'off' ? {} : { missing: true, ...(adding ? { why: 'the hourly update is running, which adds it', no_answer: true } : { why: 'not installed' }) }) });
  }
  return out;
}

const MAC_BIRTH = `
import ctypes, struct, sys
pid = int(sys.argv[1])
lib = ctypes.CDLL('/usr/lib/libproc.dylib', use_errno=True)
lib.proc_pidinfo.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_uint64, ctypes.c_void_p, ctypes.c_int]
lib.proc_pidinfo.restype = ctypes.c_int
record = ctypes.create_string_buffer(136)
if lib.proc_pidinfo(pid, 3, 0, record, 136) != 136:
    raise OSError(ctypes.get_errno(), 'cannot read process birth')
owner = struct.unpack_from('=I', record, 12)[0]
seconds, micros = struct.unpack_from('=QQ', record, 120)
print(owner, seconds, micros)
`;

function linuxStat(pid) {
  if (fs.readlinkSync('/proc/self') !== String(process.pid)) return null;
  const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
  if (!stat.startsWith(`${pid} (`) || !stat.includes(') ')) return null;
  return stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/);
}

function processIdentity(pid) {
  if (process.platform === 'linux') {
    try {
      const boot = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
      const start = linuxStat(pid)?.[19];
      return /^[0-9a-f-]{36}$/.test(boot) && /^\d+$/.test(start) ? `linux:${boot}:${start}` : null;
    } catch (e) {
      if (['ENOENT', 'ESRCH', 'EACCES', 'EPERM'].includes(e.code)) return null;
      throw e;
    }
  }
  if (!['arm64', 'x64'].includes(process.arch)) return null;
  const tools = childProcess.spawnSync('/usr/bin/xcode-select', ['-p'], { encoding: 'utf8', timeout: 5000 });
  const directory = tools.stdout?.trim();
  if (tools.error || tools.status !== 0 || !directory || !path.isAbsolute(directory)) return null;
  const python = path.join(directory, 'usr', 'bin', 'python3');
  // Never invoke /usr/bin/python3's installer stub on a Mac without developer tools.
  if (!fs.existsSync(python)) return null;
  // PROC_PIDTBSDINFO supplies the kernel's microsecond birth, not ps's rounded wall-clock rendering.
  const record = childProcess.spawnSync(python, ['-I', '-c', MAC_BIRTH, String(pid)], { encoding: 'utf8', timeout: 5000 });
  const birth = record.stdout?.trim().match(/^([1-9]\d*) ([1-9]\d*) (\d+)$/);
  return !record.error && record.status === 0 && birth?.[1] === String(pid) && Number(birth[3]) < 1000000
    ? `darwin:${birth[2]}:${birth[3]}` : null;
}

// A legacy marker may have no comparable birth. Node's CLI waits for its scheduler and
// at least one platform worker before running JS. Count all threads, including sleeping ones.
const MAC_TASK = `ObjC.import("Foundation"); ObjC.bindFunction("proc_pidinfo", ["int", ["int", "int", "unsigned long long", "void *", "int"]]);
function run([pid]) {
  const d = $.NSMutableData.dataWithLength(232);
  return $.proc_pidinfo(Number(pid), 2, 0, d.mutableBytes, 232) === 232 ? ObjC.unwrap(d.base64EncodedStringWithOptions(0)) : "";
}`;

function taskEvidence(pid) {
  if (process.platform === 'linux') {
    try {
      const fields = linuxStat(pid);
      return fields && /^\d+$/.test(fields[19]) && /^[1-9]\d*$/.test(fields[17]) ? { threads: Number(fields[17]) } : null;
    } catch (e) {
      if (['ENOENT', 'ESRCH', 'EACCES', 'EPERM'].includes(e.code)) return null;
      throw e;
    }
  }
  if (process.platform !== 'darwin' || !['arm64', 'x64'].includes(process.arch)) return null;
  const r = childProcess.spawnSync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', MAC_TASK, String(pid)], { encoding: 'utf8', timeout: 5000 });
  if (r.error || r.status !== 0) return null;
  const b = Buffer.from(r.stdout.trim(), 'base64');
  if (b.length !== 232 || b.readUInt32LE(12) !== Number(pid)) return null;
  // PROC_PIDTASKALLINFO starts with the same BSD record as the developer-tools probe.
  const seconds = b.readBigUInt64LE(120), micros = b.readBigUInt64LE(128);
  if (!seconds || micros >= 1000000n) return null;
  return { identity: `darwin:${seconds}:${micros}`, threads: b.readInt32LE(220) };
}

function previousOwnerGone(pid, identity) {
  try { process.kill(Number(pid), 0); }
  catch (e) {
    if (e.code === 'ESRCH') return true;
    if (e.code !== 'EPERM') throw e;
    // Signal permission says nothing about whether this is still the same process.
  }
  if (identity) {
    const current = processIdentity(pid);
    if (current) return current !== identity;
  }
  const current = taskEvidence(pid);
  if (identity && current?.identity) return current.identity !== identity;
  return [1, 2].includes(current?.threads) && taskEvidence(process.pid)?.threads >= 3;
}

// Darwin locks at open; Linux flock inherits our open file description as descriptor 3.
function lockMarker(file, create) {
  const darwin = process.platform === 'darwin';
  const { O_RDWR, O_CREAT, O_EXCL, O_NONBLOCK, O_NOFOLLOW } = fs.constants;
  const O_EXLOCK = 0x20; // Darwin's <sys/fcntl.h>; not exported by Node.
  let fd;
  try {
    fd = fs.openSync(file, O_RDWR | O_NOFOLLOW | O_NONBLOCK | (create ? O_CREAT | O_EXCL : 0) | (darwin ? O_EXLOCK : 0), 0o600);
  } catch (e) {
    if (!create && ['EAGAIN', 'EWOULDBLOCK', 'ENOENT'].includes(e.code)) return null;
    throw e;
  }
  if (darwin) return fd;
  let locked = false;
  try {
    const result = childProcess.spawnSync('/usr/bin/flock', ['-n', '3'], { stdio: ['ignore', 'ignore', 'pipe', fd], timeout: 5000 });
    if (result.error) throw result.error;
    if (!create && result.status === 1) return null;
    if (result.status !== 0) throw new Error(`Cannot lock agent-health marker: ${result.stderr || result.signal || result.status}`);
    locked = true;
    return fd;
  } finally {
    if (!locked) fs.closeSync(fd);
  }
}

function lockPass(state) {
  fs.mkdirSync(state, { recursive: true });
  const lock = path.join(state, 'agents.lock');
  const birth = processIdentity(process.pid);
  const fileLock = process.platform === 'darwin' || (process.platform === 'linux' && fs.existsSync('/usr/bin/flock'));
  // Older releases only accept a birth or an empty file. Mark the kernel lock in a custom
  // UUIDv8 field instead: they can still retire a dead owner, and only ever wrote UUIDv4.
  const id = randomUUID().split('-');
  if (fileLock) id[2] = '8fd0';
  const owner = `owner-${process.pid}-${id.join('-')}`;
  const staging = `${lock}.${owner}`;
  const unlink = (file) => { try { fs.unlinkSync(file); } catch (e) { if (e.code !== 'ENOENT') throw e; } };
  const rmdir = (dir) => { try { fs.rmdirSync(dir); } catch (e) { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(e.code)) throw e; } };
  const publish = () => {
    try { fs.renameSync(staging, lock); return true; }
    catch (e) { if (e.code === 'EEXIST' || e.code === 'ENOTEMPTY') return false; throw e; }
  };
  fs.mkdirSync(staging);
  const marker = path.join(staging, owner);
  let held = false, fd = null;
  try {
    if (fileLock) fd = lockMarker(marker, true);
    fs.writeFileSync(fd ?? marker, Buffer.from(birth ?? ''), { flush: true });
    // Publish the owner and directory together: there is never an ownerless live lock.
    held = publish();
    if (!held) {
      let owners;
      try { owners = fs.readdirSync(lock); } catch (e) { if (e.code !== 'ENOENT') throw e; owners = []; }
      for (const name of owners) {
        const pid = name.match(/^owner-([1-9]\d*)-[0-9a-f-]{36}$/)?.[1];
        if (!pid) throw new Error(`Unrecognized agent-health lock owner: ${name}`);
        let identity;
        try { identity = fs.readFileSync(path.join(lock, name), 'utf8'); }
        catch (e) { if (e.code === 'ENOENT') continue; throw e; }
        if (identity && !/^(linux:[0-9a-f-]{36}:\d+|darwin:\d+:\d+)$/.test(identity)) throw new Error(`Unrecognized agent-health lock identity: ${name}`);
        if (fileLock && /^owner-\d+-[0-9a-f]{8}-[0-9a-f]{4}-8fd0-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(name)) {
          const stale = lockMarker(path.join(lock, name), false);
          if (stale === null) return null;
          fs.closeSync(stale);
        } else if (!previousOwnerGone(pid, identity)) return null;
        // Retire only this stale owner's unique marker. A delayed or crashed observer
        // cannot unlink a successor's marker, and rmdir cannot remove its nonempty lock.
        unlink(path.join(lock, name));
      }
      rmdir(lock);
      held = publish();
    }
    return held ? () => {
      try { unlink(path.join(lock, owner)); rmdir(lock); }
      finally { if (fd !== null) fs.closeSync(fd); }
    } : null;
  } finally {
    if (!held) {
      if (fd !== null) fs.closeSync(fd);
      unlink(marker); rmdir(staging);
    }
  }
}

// One pass, at most every EVERY_MS whoever calls. A failure is reported when the next check finds it too, and a bad run only
// when a second run in a row went bad, so one stumble is not news, in the middle of a long rate limit either. Once for each set of failures, and again when all is well.
export async function pass(options) {
  const unlock = lockPass(options.state);
  if (!unlock) return null;
  try { return await checkPass(options); }
  finally { unlock(); }
}

async function checkPass({ state, now = Date.now(), tell, check = checkAgents, host = os.hostname().replace(/\.local$/, '') }) {
  const st = readJson(fileOf(state), {});
  if (st.checked_at && now - Date.parse(st.checked_at) < EVERY_MS - 15000) return null;
  const adding = (a) => a.missing && a.no_answer; // not a failure to tell, nor the first of two
  const was = new Map((st.agents || []).filter((a) => a.state === 'failing' && !adding(a)).map((a) => [a.label, a]));
  const before = (a) => { const b = was.get(a.label); return b?.kind === a.kind ? b : undefined; };
  const toldOf = (l) => (st.told || '').split(',').includes(l);
  // One already told keeps its row while the hourly run tries again, so the set of failures stays the same.
  const agents = (await check()).map((a) => {
    const retained = adding(a) && toldOf(a.label) && was.get(a.label);
    if (retained) return { ...retained, episode: retained.episode || randomUUID() };
    return a.state === 'failing' ? { ...a, since: before(a)?.since || iso(now), since_runs: before(a)?.since_runs ?? a.runs, episode: was.get(a.label)?.episode || randomUUID() } : a;
  });
  const bad = agents.filter((a) => a.state === 'failing');
  const again = bad.filter((a) => before(a) && !adding(a) && (!a.bad_run || a.runs !== a.since_runs));
  const key = again.map((a) => `${a.label}${a.kind ? `:${a.kind}` : ''}`).join(',');
  const episodes = again.map((a) => a.episode);
  const generation = episodes.join(',');
  const next = { checked_at: iso(now), agents, told: st.told || '', ...(st.told_generation ? { told_generation: st.told_generation } : {}), ...(st.receipt ? { receipt: st.receipt } : {}) };
  if (next.told && !next.told_generation) {
    const told = new Set(next.told.split(','));
    next.told_generation = bad.filter((a) => before(a) && told.has(`${a.label}${a.kind ? `:${a.kind}` : ''}`)).map((a) => a.episode).join(',') || 'legacy';
  }
  const received = (notice, current) => {
    if (notice.for) {
      if (current || !next.told) { next.told = notice.for; next.told_generation = notice.episodes.join(','); }
    } else if (notice.recovers === (next.told_generation || '')) {
      next.told = '';
      delete next.told_generation;
    }
  };
  const unconfirmed = [];
  const acknowledged = [];
  for (const notice of st.unconfirmed || []) {
    if (await tell.received?.(notice.key) === true) acknowledged.push({ notice, current: false });
    else unconfirmed.push(notice);
  }
  let pending = st.notice;
  if (pending && await tell.received?.(pending.key) === true) {
    acknowledged.push({ notice: pending, current: true });
    pending = null;
  }
  let unknownOrder = false;
  let newer = acknowledged;
  if (acknowledged.length && (acknowledged.length > 1 || st.receipt)) {
    const keys = [...new Set([...acknowledged.map(({ notice }) => notice.key), ...(st.receipt ? [st.receipt.key] : [])])];
    const latest = [...acknowledged, ...(st.receipt ? [{ notice: st.receipt }] : [])]
      .find(({ notice }) => keys.every((key) => key === notice.key || notice.after?.includes(key)));
    if (latest) newer = latest.notice.key === st.receipt?.key ? [] : [latest];
    else {
      const order = await tell.orderReceived?.(keys);
      if (!order) {
        unknownOrder = true;
        newer = [];
        for (const { notice } of acknowledged) {
          unconfirmed.push(notice);
          if (key && notice.for === key && notice.episodes.join(',') === generation) received(notice, true);
        }
      } else {
        const after = st.receipt ? order.indexOf(st.receipt.key) : -1;
        newer = acknowledged.filter(({ notice }) => order.indexOf(notice.key) > after)
          .sort((a, b) => order.indexOf(a.notice.key) - order.indexOf(b.notice.key));
      }
    }
  }
  for (const { notice, current } of newer) received(notice, current || (notice.for === key && notice.episodes.join(',') === generation));
  if (newer.length) next.receipt = newer.at(-1).notice;
  // Never resend an obsolete failure, but keep its key so a late receipt still gets a recovery.
  if (pending && (pending.for ? !pending.episodes.every((e) => bad.some((a) => a.episode === e)) : bad.length > 0)) {
    unconfirmed.push(pending);
    pending = null;
  }
  let text = null;
  const said = (a) => { const lines = a.log && /^its last run exited/.test(a.why) ? failingLines(a.log) : ''; return lines && `: ${lines}`; };
  if (key && (key !== next.told || (next.told_generation && generation !== next.told_generation))) text = `${again.length === 1 ? `A Housesitter job on ${host} is` : `${again.length} Housesitter jobs on ${host} are`} failing: ${again.map((a) => `${a.label}: ${a.why}${a.missing ? ' (housesitter doctor says how to add it)' : ''}${said(a)}${a.log ? ` (its log: ${a.log})` : ''}`).join('; ')}. ${again.some((a) => a.why === 'not loaded' && CLEANERS.includes(a.label)) ? "A cleaner deletes files, so don't load one again unless whoever looks after this Mac wants it. To keep it off, add it to launchd_disabled in config.json. " : ''}See all of them: housesitter restart-copilot --status`;
  else if (!bad.length && next.told && !unknownOrder) text = `Every Housesitter job on ${host} is healthy again.`;
  if (text) {
    const recovers = key ? undefined : next.told_generation || '';
    if (pending && (pending.for !== key || pending.episodes.join(',') !== generation || pending.recovers !== recovers)) {
      unconfirmed.push(pending);
      pending = null;
    }
    const after = [...new Set([...acknowledged.map(({ notice }) => notice.key), ...(st.receipt ? [st.receipt.key] : [])])];
    pending ||= { for: key, key: `housesitter-health:${randomUUID()}`, episodes, ...(after.length ? { after } : {}), ...(key ? {} : { recovers }) };
  }
  if (pending) next.notice = pending;
  if (unconfirmed.length) next.unconfirmed = unconfirmed;
  writeJson(fileOf(state), next); // Retain pacing and retry identity before the send.
  if (text) {
    if ((await tell(text, { inboundKey: next.notice.key })).ok === true) {
      received(next.notice, true);
      next.receipt = next.notice;
      delete next.notice;
      // These receipts were already observed before this newer notice was accepted.
      if (next.unconfirmed) {
        next.unconfirmed = next.unconfirmed.filter((notice) => !acknowledged.some((a) => a.notice.key === notice.key));
        if (!next.unconfirmed.length) delete next.unconfirmed;
      }
      writeJson(fileOf(state), next);
    }
  }
  return next;
}

// The ✗ rows a failed run ended its log with, just before the command's closing error. A log that ends any other way has no
// failure to quote from its last run.
export function failingLines(log) {
  let text;
  try { text = fs.readFileSync(log, 'utf8'); } catch { return ''; }
  const lines = text.trimEnd().split('\n');
  if (!lines.pop().startsWith('housesitter: ')) return '';
  const rows = [];
  while (lines.at(-1)?.startsWith('✗ ')) rows.unshift(lines.pop().slice(2));
  return rows.join('; ').slice(0, 600);
}

export function renderAgents(agents) {
  const by = (s) => agents.filter((a) => a.state === s);
  const name = (a) => a.label.replace(/^bot\.ouro\.(housesitter\.)?/, '');
  const on = agents.length - by('off').length;
  const L = [`jobs: ${by('ok').length} of ${on} healthy${by('off').length ? `; switched off: ${by('off').map((a) => `${name(a)} (${a.why})`).join(', ')}` : ''}`];
  for (const a of by('failing')) L.push(`  ✗ ${name(a)}: ${a.why}`);
  return L.join('\n');
}
