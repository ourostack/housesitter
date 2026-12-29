// What Housesitter, the agent on a KVM, does on this Mac: `mac_run` in plugins/housesitter/mcp/server.py. This Mac asks each
// KVM's page for a job and waits there, so nothing has to reach in, and it works while this Mac's own agent is stuck.
// Only on a Mac whose owner said so: housesitter fleet check-in --install --hands on.
//   node mac-jobs.mjs   (bot.ouro.housesitter.hands keeps it running)
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { kvmsOf, PAGE_PORT, tailnet } from './check-in.mjs';
import { agentLoaded, installAgent } from './recovery.mjs';

export const HANDS = 'bot.ouro.housesitter.hands';
export const PROGRAM = fileURLToPath(import.meta.url);
const OUT = 12000, ERR = 4000, PICTURE = 600000; // within the page's limit for a job's end
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const running = new Map(); // what runs now, by id: how to stop it

/** The end of a file, without the control characters that JSON would blow up. Nothing where a temp cleaner took the file. */
function tail(file, most) {
  if (!fs.existsSync(file)) return '';
  const size = fs.statSync(file).size, from = Math.max(0, size - most), buffer = Buffer.alloc(size - from), fd = fs.openSync(file, 'r');
  try { fs.readSync(fd, buffer, 0, buffer.length, from); } finally { fs.closeSync(fd); }
  return buffer.toString('utf8').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
}

/** Runs one command in a group of its own, so that it can be stopped with everything it started. Its words go to files: a program
 *  it leaves running can go on writing. */
export function runJob({ id, command, timeout_sec: limit, picture }, { home = os.homedir() } = {}) {
  return new Promise((res) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'housesitter-job-')), files = ['out', 'err'].map((f) => path.join(dir, f));
    const PATH = [path.join(home, '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':');
    const fds = files.map((f) => fs.openSync(f, 'a', 0o600));
    let timedOut = false, over = false, note = '', child, timer;
    const done = (code) => {
      if (over) return;
      over = true;
      clearTimeout(timer);
      running.delete(id);
      const ended = { id, code, timed_out: timedOut, cut: [OUT, ERR].some((most, i) => (fs.statSync(files[i], { throwIfNoEntry: false })?.size ?? 0) > most), stdout: tail(files[0], OUT), stderr: tail(files[1], ERR) + note };
      if (picture && code === 0) {
        try { if (fs.statSync(path.resolve(home, picture)).size > PICTURE) throw new Error(`it is over ${PICTURE} bytes`); ended.picture = fs.readFileSync(path.resolve(home, picture)).toString('base64'); } catch (e) { ended.stderr += `\nthe picture could not be sent: ${e.message}`; }
      }
      fs.rmSync(dir, { recursive: true, force: true });
      res(ended);
    };
    const stop = (why) => { note = `\n${why}`; try { process.kill(-child.pid, 'SIGKILL'); } catch { /* it has just ended */ } };
    try { child = spawn('/bin/bash', ['-c', command], { cwd: home, env: { ...process.env, HOME: home, PATH }, detached: true, stdio: ['ignore', ...fds] }); } catch (e) { note = e.message; } finally { fds.forEach((fd) => fs.closeSync(fd)); }
    if (!child) return done(127);
    running.set(id, () => stop('stopped, because the job that runs commands for Housesitter was restarted or switched off on this Mac'));
    timer = setTimeout(() => { timedOut = true; stop(`stopped after ${limit} s`); }, limit * 1000);
    child.on('error', (e) => { note = e.message; done(127); });
    child.on('exit', (code, signal) => done(code ?? 128 + (os.constants.signals[signal] ?? 0)));
  });
}

/** Stops every command under way, which then ends as any other does. Returns how many there were. */
export function stopAll() {
  for (const stop of running.values()) stop();
  return running.size;
}

const ask = async (kvm, body, fetchFn, ms) => {
  const r = await fetchFn(`https://${kvm}:${PAGE_PORT}/api/jobs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(ms) });
  const said = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(said.error || `HTTP ${r.status}`), { status: r.status });
  return said;
};

/** Says something about a job until the KVM has heard it. False when the KVM no longer has that job for this Mac. */
export async function tell(kvm, body, { fetchFn, pause = 2000, tries = 20 }) {
  for (let i = 0; i < tries; i += 1) {
    try { await ask(kvm, body, fetchFn, 10000); return true; } catch (e) { if (e.status === 404) return false; }
    await sleep(pause);
  }
  return false;
}

/** Asks one KVM once. A job runs only once the KVM has heard that it is taken: until then Housesitter can still take it back.
 *  Returns the job, already begun, with `ended`: whether the KVM heard how it ended. */
export async function once(kvm, { fetchFn, log = () => {}, run = runJob, ...rest }) {
  const { job } = await ask(kvm, {}, fetchFn, 45000);
  if (!job || !(await tell(kvm, { take: job.id }, { fetchFn, ...rest }))) return null;
  log(`${new Date().toISOString()} ${kvm} asked for ${job.id}: ${JSON.stringify(job.command)}`);
  const ended = run(job).catch((e) => ({ id: job.id, code: 127, timed_out: false, cut: false, stdout: '', stderr: e.message })).then((r) => {
    log(`${new Date().toISOString()} ${job.id} ${r.timed_out ? `was stopped after ${job.timeout_sec} s` : `ended with ${r.code}`}`);
    return tell(kvm, r, { fetchFn, ...rest });
  });
  return { job, ended };
}

/** Asks every KVM on the tailnet, for as long as this runs. Which there are is read again every ten minutes. */
export async function serve({ net = tailnet, log = console.log, every = 600000, rest = 60000, turns = Infinity } = {}) {
  const asking = new Map();
  for (let i = 0; i < turns; i += 1) {
    try {
      const { status, fetchFn } = net();
      const there = new Set(kvmsOf(status).map((k) => k.kvm));
      for (const kvm of asking.keys()) if (!there.has(kvm)) asking.delete(kvm);
      for (const kvm of there) {
        const known = asking.has(kvm);
        asking.set(kvm, { fetchFn });
        if (known) continue; // its loop goes on, with the new way to reach it
        (async () => {
          while (asking.has(kvm)) {
            // A long job never keeps the next one waiting. A KVM without this door, or without an owner, is asked again in a minute.
            try { await once(kvm, { ...asking.get(kvm), log }); } catch (e) { await sleep(e.status ? rest : rest / 12); }
          }
        })();
      }
    } catch (e) { log(`${new Date().toISOString()} ${e.message}`); }
    await sleep(asking.size ? every : rest);
  }
  asking.clear();
}

/** Adds the job, or brings it up to date. One that is off on purpose stays off. */
export async function keepHands({ node, program, install = installAgent, loaded = agentLoaded }) {
  const job = { label: HANDS, program: [node, program], env: { PATH: '/usr/bin:/bin:/usr/sbin', HOME: os.homedir() }, keepAlive: true, interactive: true, logName: 'housesitter-hands.launchd.log' };
  const want = await install({ ...job, dry: true });
  if (want.held) return want;
  if (fs.existsSync(want.plist) && fs.readFileSync(want.plist, 'utf8') === want.text && await loaded(HANDS)) return { ok: true };
  return install(job);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === PROGRAM) {
  // A new release restarts this, and `--hands off` ends it: what runs ends with it, and Housesitter hears so. launchd waits 20 s.
  process.on('SIGTERM', async () => { if (stopAll()) await sleep(5000); process.exit(0); });
  await serve();
}
