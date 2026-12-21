// Do the launchd agents Housesitter owns really run? launchd starts every one of them at login and on its schedule, so
// its own record of the last run is the proof: loaded, started, and exited 0 (a KeepAlive job: running now). Never a file
// one of them wrote. The heartbeat and the OS-update job both ask every few minutes, so each is checked by the other, and
// after a deploy or a restart the answer is about runs of the new code.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from './config.mjs';
import { iso, readJson, run, writeJson } from './recovery.mjs';

export const EVERY_MS = 5 * 60000;
const PREFIX = 'bot.ouro.housesitter';
const fileOf = (dir) => path.join(dir, 'agents.json');

// `launchctl print gui/<uid>/<label>`, and `launchctl print-disabled gui/<uid>`.
export function parseAgent(text) {
  const s = String(text || '');
  const num = (k) => { const m = s.match(new RegExp(`^\\t${k} = (-?\\d+)`, 'm')); return m ? Number(m[1]) : null; };
  return { loaded: /^\tstate = /m.test(s), running: /^\tstate = running/m.test(s), pid: num('pid'), runs: num('runs') ?? 0, exit: num('last exit code') };
}

// One agent's answer: { label, state: ok | off | failing, why }. Off is someone's choice (launchd_disabled, or launchctl
// disable), so it is shown and never reported as a failure.
export function judgeAgent({ label, held, disabled, keepAlive, a }) {
  if (held || disabled) return { label, state: 'off', why: held ? 'held off in the config (launchd_disabled)' : 'switched off with launchctl' };
  if (!a.loaded) return { label, state: 'failing', why: 'not loaded' };
  if (a.running) return { label, state: 'ok', why: `running (pid ${a.pid})` };
  if (!a.runs) return { label, state: 'failing', why: 'loaded, but it did not start' };
  if (keepAlive) return { label, state: 'failing', why: 'it should be running all the time, and is not' };
  if (a.exit !== 0) return { label, state: 'failing', why: a.exit == null ? 'its last run was stopped by a signal' : `its last run exited ${a.exit}` };
  return { label, state: 'ok', why: 'its last run exited 0' };
}

export async function checkAgents({ home = os.homedir(), uid = process.getuid(), launchctl = (a) => run('/bin/launchctl', a), held = loadConfig().launchd_disabled } = {}) {
  const dir = path.join(home, 'Library', 'LaunchAgents');
  const labels = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.startsWith(PREFIX) && f.endsWith('.plist')).map((f) => f.slice(0, -6)).sort() : [];
  const off = String((await launchctl(['print-disabled', `gui/${uid}`])).stdout || '');
  const out = [];
  for (const label of labels) {
    const r = await launchctl(['print', `gui/${uid}/${label}`]);
    out.push(judgeAgent({
      label, held: Array.isArray(held) && held.includes(label), disabled: off.includes(`"${label}" => disabled`),
      keepAlive: /<key>KeepAlive<\/key>\s*<true\/>/.test(fs.readFileSync(path.join(dir, `${label}.plist`), 'utf8')),
      a: r.code === 0 ? parseAgent(r.stdout) : { loaded: false },
    }));
  }
  return out;
}

// One pass, at most every EVERY_MS whoever calls. An agent is reported when two checks in a row found it failing (a job
// that is just being reloaded is not news), once for each set of failures, and again when all of them run.
export async function pass({ state, now = Date.now(), tell, check = checkAgents }) {
  const st = readJson(fileOf(state), {});
  if (st.checked_at && now - Date.parse(st.checked_at) < EVERY_MS - 15000) return null;
  const agents = await check();
  const bad = agents.filter((a) => a.state === 'failing');
  const again = bad.filter((a) => (st.agents || []).some((p) => p.label === a.label && p.state === 'failing'));
  const next = { checked_at: iso(now), agents, told: st.told || '' };
  writeJson(fileOf(state), next); // before the message, which can take a minute: the other job must not send it too
  const key = again.map((a) => a.label).join(',');
  let text = null;
  if (key && key !== next.told) text = `${again.length === 1 ? 'A Housesitter job on this Mac is' : `${again.length} Housesitter jobs on this Mac are`} not running: ${again.map((a) => `${a.label}: ${a.why}`).join('; ')}. See all of them: housesitter restart-copilot --status`;
  else if (!bad.length && next.told) text = 'Every Housesitter job on this Mac runs again.';
  if (text && (await tell(text)).ok) writeJson(fileOf(state), { ...next, told: bad.length ? key : '' });
  return next;
}

export function renderAgents(agents) {
  const by = (s) => agents.filter((a) => a.state === s);
  const name = (a) => a.label.replace(`${PREFIX}.`, '');
  const L = [`agents: ${by('ok').length} of ${agents.length} running${by('failing').length ? `, ${by('failing').length} FAILING` : ''}${by('off').length ? `; off on purpose: ${by('off').map(name).join(', ')}` : ''}`];
  for (const a of by('failing')) L.push(`  ✗ ${name(a)}: ${a.why}`);
  return L.join('\n');
}
