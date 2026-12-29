// What Housesitter, the agent on a KVM, asks this Mac to do: `mac_run` in plugins/housesitter/mcp/server.py. This Mac asks each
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
const OUT = 12000, ERR = 4000; // with the page's limit of 64 KB for what a Mac sends
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

/** The end of what it wrote, without the control characters that JSON would blow up. */
const end = (text, most) => text.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '').slice(-most);

/** Runs one command in a group of its own, so that a command that takes too long ends with everything it started. */
export function runJob({ id, command, timeout_sec: limit }, { home = os.homedir() } = {}) {
  return new Promise((res) => {
    const PATH = [path.join(home, '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':');
    const child = spawn('/bin/bash', ['-c', command], { cwd: home, env: { ...process.env, HOME: home, PATH }, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const said = { stdout: '', stderr: '' }, cut = { stdout: false, stderr: false };
    let timedOut = false, over = false;
    for (const [k, most] of [['stdout', OUT], ['stderr', ERR]]) {
      child[k].setEncoding('utf8').on('data', (d) => { said[k] += d; if (said[k].length > most) { cut[k] = true; said[k] = said[k].slice(-most); } });
    }
    const done = (code) => {
      if (over) return;
      over = true;
      clearTimeout(timer);
      child.stdout.destroy();
      child.stderr.destroy();
      res({ id, code, timed_out: timedOut, cut: cut.stdout || cut.stderr, stdout: end(said.stdout, OUT), stderr: end(said.stderr, ERR) });
    };
    const timer = setTimeout(() => { timedOut = true; try { process.kill(-child.pid, 'SIGKILL'); } catch { /* it has just ended */ } }, limit * 1000);
    child.on('error', (e) => { said.stderr = e.message; done(127); });
    // A program it left running in the background may hold its output open for days: the command itself is what counts.
    child.on('exit', (code) => setTimeout(done, 300, code ?? 1));
  });
}

const ask = async (kvm, body, fetchFn, ms) => {
  const r = await fetchFn(`https://${kvm}:${PAGE_PORT}/api/jobs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(ms) });
  const said = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(said.error || `HTTP ${r.status}`), { status: r.status });
  return said;
};

/** Says how a job ended until the KVM has it, for as long as Housesitter still waits. */
export async function tellEnd(kvm, ended, { fetchFn, pause = 2000, tries = 20 }) {
  for (let i = 0; i < tries; i += 1) {
    try { await ask(kvm, ended, fetchFn, 10000); return true; } catch (e) { if (e.status === 404) return false; }
    await sleep(pause);
  }
  return false;
}

/** Asks one KVM once. Returns what it was given to do, already begun, with `ended`: whether the KVM heard how it ended. */
export async function once(kvm, { fetchFn, log = () => {}, run = runJob, ...rest }) {
  const { job } = await ask(kvm, {}, fetchFn, 45000);
  if (!job) return null;
  log(`${new Date().toISOString()} ${kvm} asked for ${job.id}: ${JSON.stringify(job.command)}`);
  const ended = run(job).then((r) => {
    log(`${new Date().toISOString()} ${job.id} ${r.timed_out ? `was stopped after ${job.timeout_sec} s` : `ended with ${r.code}`}`);
    return tellEnd(kvm, r, { fetchFn, ...rest });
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
        const mine = { fetchFn };
        const known = asking.has(kvm);
        asking.set(kvm, mine);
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
}

/** Adds the job, or brings it up to date. One that is off on purpose stays off. */
export async function keepHands({ node, program, install = installAgent, loaded = agentLoaded }) {
  const job = { label: HANDS, program: [node, program], env: { PATH: '/usr/bin:/bin:/usr/sbin', HOME: os.homedir() }, keepAlive: true, interactive: true, logName: 'housesitter-hands.launchd.log' };
  const want = await install({ ...job, dry: true });
  if (want.held) return want;
  if (fs.existsSync(want.plist) && fs.readFileSync(want.plist, 'utf8') === want.text && await loaded(HANDS)) return { ok: true };
  return install(job);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === PROGRAM) await serve();
