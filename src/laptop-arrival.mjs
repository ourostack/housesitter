// `housesitter laptop-arrival`: when a Mac that has been away comes back online, bring it up to date and say so once.
//
// Written for Ari's laptop, which goes to the office for days. From the always-on Mac, with no model turns, one pass a minute:
//   1. Is it back? Agency Hub lists its device online (a cheap GET); then its Mac bus must answer a shell command.
//   2. A new arrival (it was gone for 10 minutes or more, or it rebooted) starts a fresh run of the steps below. A short
//      network blip does not. Each step looks at the laptop first and acts only when something is off, so running the
//      whole list twice changes nothing the second time.
//        housesitter  the laptop has a current checkout of this tool (it does the restart and the checks there)
//        app          the Copilot app is at least as new as the one on this Mac and runs the newest Desk; if not, restart
//                     it with its sessions saved and resumed (READY/DEFER, as on this Mac). It waits while someone is using
//                     the laptop; a locked screen is not "using" it, and the quit then goes by signal, not by menu.
//        retire       the jobs the mini has taken over are unloaded and their plists moved aside (never deleted)
//        verify       the laptop's Hub daemon is connected, tracks every session and is under launchd; it can read this
//                     Mac's device and sessions in Hub's service; the app and Desk are at their floor
//        sessions     Shepherd's retire duty archives the laptop's own stale sessions whose work it can confirm (it plans first and
//                     applies only what the plan says is safe; anything unconfirmed stays and is listed; nothing is deleted)
//        report       the agent is told once, so Ari hears "the laptop is up; you can steer the mini from it"
//        macd         once the checkout and verify are done (not behind the app step), the laptop's Mac bus daemon is updated to the current tools, and must then run from a new release folder (proved by ping)
//   3. A step that cannot finish says why; the agent hears once, after 20 minutes, which step is stuck and why.
// The route to the laptop is whatever `route` names in the config: `<route...> sh <peer> --timeout <s> '<cmd>'` runs a shell
// command there and hackamore's `gate check`, run on the laptop through the bus shell, says whether a person is using it. State: arrival.json in the state folder.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { hhmm, iso, readJson, realTell, writeJson } from './recovery.mjs';
import { stateDir } from './copilot-app.mjs';
import { COOLDOWN_MS } from './plugin-updates.mjs';
import { HUB_BASE, HUB_RESOURCE } from './steer.mjs';

export const DEFAULTS = {
  peer: 'laptop',
  route: [],
  hub_device_id: null,
  mini_device_name: null, // the always-on Mac's name in Hub, for the laptop's "can I see it" check
  target_app: 'mini', // 'mini': at least the version of this Mac's app
  min_desk: '3.2.154',
  housesitter_git: 'https://github.com/ourostack/housesitter.git',
  retire: [], // [{ label, requires_local_job? }]
  laptop_sessions_retire: true, // the `sessions` step
  shepherd_git: 'https://github.com/ourostack/shepherd.git',
  macd_update: false,
  macd_poll_ms: 10000, // after an update: how often, and how many times, the laptop's macd is asked which release it runs
  macd_poll_tries: 12,
  probe_every_ms: 5 * 60000, // route probe when Hub's service cannot be read
  down_gap_ms: 10 * 60000,
  blocked_tell_ms: 20 * 60000,
  app_fallback_ms: 45 * 60000, // how long the app's own updater gets before brew is tried
  restart_max: 2, // per arrival
  restart_per_day: 2, // across arrivals: a Hub flap starts a new arrival but never a new budget
  idle_min_ms: 10 * 60000, // an unlocked laptop must have had no keyboard or mouse input this long
  step_tries: 6,
};

export const cmpVersion = (a, b) => {
  const pa = String(a || '0').split(/[.-]/).map((x) => parseInt(x, 10) || 0), pb = String(b || '0').split(/[.-]/).map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) < (pb[i] || 0) ? -1 : 1;
  return 0;
};

export const parseKv = (text) => Object.fromEntries(String(text || '').split('\n').map((l) => l.match(/^([a-z_]+)=(.*)$/)).filter(Boolean).map((m) => [m[1], m[2].trim()]));

// The first line of `gate check` is OPEN or CLOSED with the reason. A locked screen is not a person at work.
export function parseGate(text) {
  const t = String(text || '');
  if (/^OPEN/m.test(t)) { const m = t.match(/idle (\d+) ?s/i); return { state: 'idle', why: t.trim().split('\n')[0], idle_s: m ? Number(m[1]) : null }; }
  if (/locked|login window|screen saver/i.test(t)) return { state: 'locked', why: t.trim().split('\n')[0] };
  if (/CLOSED/.test(t)) return { state: 'active', why: t.trim().split('\n')[0] };
  return { state: 'unknown', why: t.trim().split('\n')[0] || 'no answer' };
}

const PATH_PREFIX = 'export PATH="$(ls -d "$HOME"/.nvm/versions/node/v22* 2>/dev/null | sort -V | tail -1)/bin:$HOME/.config/agency/CurrentVersion:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"';
const APP = '/Applications/GitHub Copilot.app';
const HS = '$HOME/code/housesitter';
const SH = '$HOME/code/shepherd';
const RETIRE_CFG = '$HOME/.config/housesitter/laptop-retire.json';

export const SCRIPTS = {
  facts: `${PATH_PREFIX}
echo "boot=$(sysctl -n kern.boottime | sed -n 's/^{ sec = \\([0-9]*\\),.*/\\1/p')"
echo "now=$(date +%s)"
echo "user=$(id -un)"
echo "app=$(defaults read "${APP}/Contents/Info" CFBundleShortVersionString 2>/dev/null)"
echo "app_pid=$(ps -axo pid=,comm= | awk -v p="${APP}/Contents/MacOS/" '{ pid = $1; sub(/^ *[0-9]+ +/, "") } index($0, p) == 1 { print pid; exit }')"
echo "node=$(node -v 2>/dev/null)"
echo "hs=$(git -C ${HS} rev-parse --short HEAD 2>/dev/null)"
echo "jobs=$(launchctl list 2>/dev/null | awk 'NR>1{print $3}' | paste -sd, -)"
echo "plists=$(ls "$HOME"/Library/LaunchAgents 2>/dev/null | sed -n 's/\\.plist$//p' | paste -sd, -)"`,
  housesitter: (git) => `${PATH_PREFIX}
set -e
mkdir -p "$HOME/code"
if [ -d ${HS}/.git ]; then git -C ${HS} fetch -q origin && git -C ${HS} merge --ff-only -q origin/main; else git clone -q ${git} ${HS}; fi
cd ${HS}
[ -d node_modules/@ouro.bot/hackamore ] || npm install --omit=dev --no-audit --no-fund --silent
echo "hs=$(git rev-parse --short HEAD)"`,
  // hackamore's gate check judges the Mac it runs on; the checkout's pinned copy is the one the mini uses.
  gate: `${PATH_PREFIX}
cd ${HS} 2>/dev/null && [ -f node_modules/@ouro.bot/hackamore/bin/hackamore.mjs ] && node --no-warnings node_modules/@ouro.bot/hackamore/bin/hackamore.mjs gate check 2>&1 | head -3; true`,
  plugins: `${PATH_PREFIX}
cd ${HS} && node bin/housesitter.mjs restart-copilot --plugin-updates --dry-run --json 2>/dev/null | tail -1`,
  restartStatus: `${PATH_PREFIX}
cd ${HS} && node bin/housesitter.mjs restart-copilot --status --json 2>/dev/null | tail -1`,
  // Every restart-copilot job that was ever started leaves one run-<time>.log here: the laptop's own record, whichever version
  // or trigger (an arrival, the plugin-update job, a person) started it.
  restartRuns: `ls "$HOME/Library/Caches/housesitter/restart-copilot" 2>/dev/null | grep '^run-'; true`,
  restart: ({ sigterm, why }) => `${PATH_PREFIX}
cd ${HS} && node bin/housesitter.mjs restart-copilot --resume --detach ${sigterm ? '--sigterm ' : ''}--why '${why.replace(/'/g, '')}' 2>&1 | tail -3`,
  retire: (label) => `uid=$(id -u)
launchctl bootout "gui/$uid/${label}" 2>/dev/null || true
if [ -f "$HOME/Library/LaunchAgents/${label}.plist" ]; then mkdir -p "$HOME/Library/LaunchAgents.retired" && mv "$HOME/Library/LaunchAgents/${label}.plist" "$HOME/Library/LaunchAgents.retired/${label}.plist.$(date +%Y%m%d%H%M%S)"; fi
echo "retired=${label}"`,
  verify: (peer) => `${PATH_PREFIX}
cd ${HS} && node bin/housesitter.mjs steer --repair --no-sessions ${peer ? `--peer '${peer.replace(/'/g, '')}' ` : ''}--json 2>/dev/null | tail -1`,
  shepherd: (git) => `${PATH_PREFIX}
set -e
mkdir -p "$HOME/code"
if [ -d ${SH}/.git ]; then before=$(git -C ${SH} rev-parse HEAD); git -C ${SH} fetch -q origin && git -C ${SH} merge --ff-only -q origin/main; else before=none; git clone -q ${git} ${SH}; fi
cd ${SH}
if [ ! -d node_modules ] || [ "$before" != "$(git rev-parse HEAD)" ]; then npm install --omit=dev --no-audit --no-fund --silent; fi
echo "sh=$(git rev-parse --short HEAD)"`,
  // The retire config is housesitter's own file, so Shepherd's own retire.json on the laptop is never touched.
  retirePlan: `${PATH_PREFIX}
mkdir -p "$HOME/.config/housesitter" && [ -f "${RETIRE_CFG}" ] || printf '{"enabled":true}\n' > "${RETIRE_CFG}"
cd ${SH} && SHEPHERD_RETIRE_CONFIG="${RETIRE_CFG}" node bin/shepherd.mjs retire plan --json 2>/dev/null | tail -1`,
  retireApply: `${PATH_PREFIX}
cd ${SH} && SHEPHERD_RETIRE_CONFIG="${RETIRE_CFG}" node bin/shepherd.mjs retire apply --json 2>/dev/null | tail -1`,
  appUpgrade: `${PATH_PREFIX}
brew upgrade --cask --greedy github-copilot-app 2>&1 | tail -3`,
};

// Loaded and either running or idle after a clean last exit (interval jobs sit idle between runs).
export const jobUsable = (text) => /state = running/.test(text) || (/state = (waiting|not running)/.test(text) && /last exit code = 0\b/.test(text));

// `mac macd <peer> ping` prints one JSON line whose data names the daemon's pid and the release folder it runs from.
export async function macdIdentity(deps, cfg) {
  try {
    const r = await deps.mac(['macd', cfg.peer, 'ping'], 30000);
    const j = parseJsonLine(r.stdout);
    return j?.data?.pid ? { pid: j.data.pid, dir: j.data.dir || null } : null;
  } catch { return null; }
}

const parseJsonLine = (t) => { try { return JSON.parse(String(t).trim().split('\n').filter(Boolean).at(-1)); } catch { return null; } };

export const STEPS = ['housesitter', 'app', 'retire', 'verify', 'sessions', 'report', 'macd'];

export function describePlan(cfg) {
  return [
    `detect: its bus answers a shell command (Hub saying the device is offline only delays that check to the next probe)`,
    `housesitter: a current checkout of this tool on the laptop (${cfg.housesitter_git})`,
    `app: the Copilot app at least ${cfg.target_app === 'mini' ? "this Mac's version" : cfg.target_app} and Desk at least ${cfg.min_desk}; otherwise restart it with its sessions saved and resumed (waits while someone uses the laptop)`,
    `retire: ${cfg.retire.length ? `unload and move aside ${cfg.retire.map((r) => r.label).join(', ')}` : 'nothing configured'}`,
    `verify: the laptop's Hub daemon connected, tracking every session, under launchd; it can read this Mac's device in Hub`,
    `sessions: ${cfg.laptop_sessions_retire === false ? 'off' : "run Shepherd on the laptop and archive its stale local sessions only where it confirms the work is done (plan first; the rest stay and are listed; nothing deleted)"}`,
    `report: tell the agent once that the laptop is up and the Mac can be steered from it`,
    `macd: ${cfg.macd_update ? "update the laptop's Mac bus daemon, then require it to answer" : 'not configured'}`,
  ];
}

export function loadConfig(file) {
  const raw = readJson(file, null);
  if (!raw) throw new Error(`no config at ${file}: write it with "peer" (the returning Mac) and "route" (the command that reaches it), as "housesitter laptop-arrival --help" shows`);
  const cfg = { ...DEFAULTS, ...raw };
  if (!Array.isArray(cfg.route) || !cfg.route.length) throw new Error('the config needs "route": the command that reaches the laptop, such as ["/path/to/mac"]');
  return cfg;
}

// ---------- the real dependencies ----------

const exec = (file, argv, timeoutMs, env = process.env) => new Promise((res) => {
  execFile(file, argv, { timeout: timeoutMs, env, maxBuffer: 16 << 20 }, (err, stdout, stderr) => res({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: String(stdout || ''), stderr: String(stderr || '') }));
});

export function realArrivalDeps(cfg, { home = os.homedir(), state = stateDir(), env = process.env } = {}) {
  let token = null;
  const hubGet = async (p) => {
    if (!token) {
      const az = env.HOUSESITTER_AZ || ['/opt/homebrew/bin/az', '/usr/local/bin/az', '/usr/bin/az'].find((f) => fs.existsSync(f));
      if (!az) throw new Error('no az CLI for a Hub token');
      const r = await exec(az, ['account', 'get-access-token', '--resource', HUB_RESOURCE, '--query', 'accessToken', '-o', 'tsv'], 30000, env);
      if (r.code !== 0 || !r.stdout.trim()) throw new Error('az would not give a Hub token');
      token = r.stdout.trim();
    }
    const r = await fetch(`${HUB_BASE}${p}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20000) });
    if (r.status !== 200) throw new Error(`Hub answered ${r.status}`);
    return r.json();
  };
  const mac = (argv, timeoutMs = 60000) => exec(cfg.route[0], [...cfg.route.slice(1), ...argv], timeoutMs, env);
  const sh = async (cmd, timeoutS = 20) => {
    const r = await mac(['sh', cfg.peer, '--timeout', String(timeoutS), cmd], (timeoutS + 25) * 1000);
    const text = `${r.stdout}\n${r.stderr}`;
    // A route that answers through a model session is not a watcher's route: refuse it.
    if (/via relay/.test(text)) return { ok: false, noRelay: true, out: '', err: 'the route answered through a model-backed relay, which a watcher must not use', code: 1 };
    return { ok: r.code === 0, noRelay: /no-relay/.test(text), out: r.stdout, err: r.stderr.trim().slice(0, 300), code: r.code };
  };
  return {
    now: () => Date.now(),
    hubDevice: async (id) => {
      const list = await hubGet('/devices');
      const d = (Array.isArray(list) ? list : []).find((x) => String(x.deviceId).toLowerCase() === String(id).toLowerCase());
      return d ? { listed: true, online: Boolean(d.online), lastSeenAt: d.lastSeenAt } : { listed: false, online: false };
    },
    mac,
    sh,
    gate: async () => { const r = await sh(SCRIPTS.gate, 40); return parseGate(r.ok || r.out ? r.out : r.err); },
    miniVersion: async () => (await exec('/usr/bin/defaults', ['read', `${APP}/Contents/Info`, 'CFBundleShortVersionString'], 10000)).stdout.trim() || null,
    miniJobRunning: async (label) => jobUsable((await exec('/bin/launchctl', ['print', `gui/${process.getuid()}/${label}`], 10000)).stdout),
    readState: () => readJson(path.join(state, 'arrival.json'), null),
    writeState: (o) => writeJson(path.join(state, 'arrival.json'), o),
    log: (line) => { try { fs.mkdirSync(state, { recursive: true }); const f = path.join(state, 'arrival.log'); if (fs.existsSync(f) && fs.statSync(f).size > 1 << 20) fs.renameSync(f, `${f}.1`); fs.appendFileSync(f, `${line}\n`); } catch { /* a courtesy */ } },
    liveSessions: async () => {
      const bin = path.join(home, 'Library', 'Application Support', 'housesitter', 'releases', 'shepherd', 'current', 'bin', 'shepherd.mjs');
      const r = await exec(process.execPath, [bin, 'sessions', '--json'], 60000, env);
      return r.code === 0 ? JSON.parse(r.stdout).sessions : [];
    },
    tell: realTell({ state, home }),
  };
}

// ---------- one pass ----------

// A Hub flap on the same boot is the same arrival as far as restarts go: it carries the count over.
const newEpoch = (now, boot, prev = null) => ({ id: iso(now), started: iso(now), boot: boot || null, steps: {}, told: {}, restarts: boot && prev?.boot === boot ? prev.restarts || 0 : 0 });

async function readFacts(deps) {
  const r = await deps.sh(SCRIPTS.facts, 25);
  return r.ok ? { ok: true, facts: parseKv(r.out) } : { ok: false, noRelay: r.noRelay, err: r.err };
}

// Who is back? 'up' with facts, 'hub-only' (Hub lists it, its bus does not answer), or 'down'.
export async function detect(cfg, st, deps, now) {
  let hub = null;
  try { hub = await deps.hubDevice(cfg.hub_device_id); } catch (e) { hub = { error: String(e.message || e).slice(0, 100) }; }
  const probeDue = !st?.last_probe || now - Date.parse(st.last_probe) >= cfg.probe_every_ms;
  const hubSays = hub.error ? `Hub's service could not be read (${hub.error})` : hub.online ? null : hub.listed ? `Hub lists the laptop's device offline (last seen ${hub.lastSeenAt})` : "Hub does not list the laptop's device";
  // Hub drops the device on a boot that is still running, so its word alone is not "down": the route to the laptop decides, on the probe's schedule.
  if (hubSays && !probeDue) return { kind: !hub.error || st?.phase !== 'up' ? 'down' : 'up-unchecked', why: hub.error ? `${hubSays}; next probe of the bus is not due` : hubSays, hub };
  const f = await readFacts(deps);
  if (!f.ok) return hubSays ? { kind: 'down', why: `${hubSays}, and ${f.noRelay ? 'its Mac bus does not answer (no relay)' : `its shell did not answer: ${f.err}`}`, hub, probed: true } : { kind: 'hub-only', why: f.noRelay ? 'its Mac bus does not answer yet (no relay)' : `its shell did not answer: ${f.err}`, hub, probed: true };
  return { kind: 'up', facts: f.facts, hub, probed: true };
}

const stepNote = (st, name) => st.epoch.steps[name] || {};
const setStep = (st, name, status, detail, now) => {
  const prev = st.epoch.steps[name] || {};
  st.epoch.steps[name] = { status, detail, at: iso(now), tries: status === 'fail' ? (prev.tries || 0) + 1 : prev.tries || 0, since: prev.status === status ? prev.since : iso(now) };
};

async function stepHousesitter({ cfg, deps, opts }) {
  const r0 = await deps.sh('git -C "$HOME/code/housesitter" rev-parse --short HEAD 2>/dev/null; true', 10);
  const had = r0.out.trim();
  if (opts.dry_run) return { status: 'would', detail: had ? `would update the checkout (${had})` : 'would clone it' };
  const r = await deps.sh(SCRIPTS.housesitter(cfg.housesitter_git), 280);
  if (!r.ok) return { status: 'fail', detail: `the checkout did not update: ${r.err || r.out.trim().split('\n').at(-1)}` };
  return { status: 'done', detail: `housesitter ${parseKv(r.out).hs || '?'} on the laptop` };
}

// The times of the restart jobs the laptop has run, from the names of their run logs (run-2026-11-25T07-04-21-932Z.log).
export const parseRestartRuns = (text) => String(text || '').split('\n').map((l) => l.match(/run-(\d{4}-\d\d-\d\d)T(\d\d)-(\d\d)-(\d\d)-(\d+)Z\.log/)).filter(Boolean).map((m) => `${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z`);

// Every restart the laptop ran, plus those this Mac recorded that the laptop's run logs do not show. A record and its run log
// are the same restart when the log follows the record within five minutes (the arrival steps before it take 1-2 min).
export function restartHistory(recorded, runs, now, windowMs = 86400000) {
  const ts = (xs) => (xs || []).map((x) => Date.parse(x)).filter((t) => Number.isFinite(t) && now - t < windowMs).sort((a, b) => a - b);
  const ran = ts(runs), left = [...ran];
  const extra = ts(recorded).filter((t) => {
    const i = left.findIndex((r) => r - t >= -5000 && r - t <= 300000);
    if (i < 0) return true;
    left.splice(i, 1);
    return false;
  });
  return [...ran, ...extra].sort((a, b) => a - b).map(iso);
}

export function appNeed({ app, desk, plug, target, minDesk, running = true }) {
  const why = [];
  if (!app) why.push('its version is unreadable');
  else if (target && cmpVersion(app, target) < 0) why.push(`app ${app} is older than ${target}`);
  const dv = (plug?.loaded || []).find((l) => l.name === 'desk')?.version || desk || null;
  // An empty list from a running app is an unreadable list, not proof that the app is down: it never causes a restart.
  if (plug && !(plug.loaded || []).length) { if (!running) why.push('no Desk is loaded (the app is not running)'); }
  else if (dv && cmpVersion(dv, minDesk) < 0) why.push(`Desk ${dv} is older than ${minDesk}`);
  if (plug?.updates?.length) why.push(`${plug.updates.map((u) => `${u.name} ${u.from} → ${u.to}`).join(', ')} waiting in the plugin cache`);
  // A floor is a version the Mac cannot do without; a plugin waiting in the cache is only a newer one.
  return { need: why.length > 0, why, desk: dv, floor: why.some((w) => !/waiting in the plugin cache/.test(w)) };
}

async function stepApp({ cfg, deps, st, now, facts, opts }) {
  const target = cfg.target_app === 'mini' ? await deps.miniVersion() : cfg.target_app;
  const rs = parseJsonLine((await deps.sh(SCRIPTS.restartStatus, 25)).out);
  if (rs?.state === 'running' && !rs.stale) return { status: 'wait', detail: `a restart is running on the laptop (${rs.step || 'working'})` };
  if (opts.dry_run && !facts.hs) return { status: 'would', detail: 'after the checkout, would compare the app and Desk against their floors and restart it if behind' };
  const plug = parseJsonLine((await deps.sh(SCRIPTS.plugins, 60)).out);
  if (!plug) return { status: 'fail', detail: 'could not read which Desk the laptop\'s app has loaded' };
  const n = appNeed({ app: facts.app, plug, target, minDesk: cfg.min_desk, running: Boolean(facts.app_pid) });
  if (!n.need) return { status: 'done', detail: `app ${facts.app}, Desk ${n.desk || 'current'}` };
  const ep = st.epoch;
  const sinceArrival = now - Date.parse(ep.started);
  // The app updates itself; after it has had its time, the cask is the fallback (once per arrival).
  if (n.why.some((w) => /older than \d/.test(w) && /^app/.test(w)) && sinceArrival >= cfg.app_fallback_ms && !ep.told.brew && ep.restarts >= 1) {
    if (opts.dry_run) return { status: 'would', detail: `would run brew upgrade for the app (${n.why.join('; ')})` };
    const g = await deps.gate();
    if (g.state !== 'idle' && g.state !== 'locked') return { status: 'wait', detail: `the app's own updater has not caught up and the laptop is in use or unreadable (${g.why})` };
    ep.told.brew = iso(now);
    const b = await deps.sh(SCRIPTS.appUpgrade, 280);
    return { status: 'wait', detail: `brew upgrade for the app: ${b.out.trim().split('\n').at(-1) || b.err}` };
  }
  if (ep.restarts >= cfg.restart_max) return { status: 'wait', detail: `restarted ${ep.restarts} times this arrival and still behind (${n.why.join('; ')}); waiting for the app's own updater` };
  // The laptop's run logs are the record of what was done to it; this Mac's own list only adds what it started and could not see.
  const runs = await deps.sh(SCRIPTS.restartRuns, 25);
  if (!runs.ok) return { status: 'wait', detail: `cannot read how often the app was restarted today (${(runs.err || runs.out).trim().split('\n').at(-1) || 'no answer'}); no restart until it can` };
  const day = restartHistory(st.restart_log, parseRestartRuns(runs.out), now);
  if (day.length >= cfg.restart_per_day) return { status: 'wait', detail: `restarted ${day.length} times in the last day and still behind (${n.why.join('; ')}); no more until the oldest is a day old` };
  if (!n.floor && day.length && now - Date.parse(day.at(-1)) < COOLDOWN_MS) return { status: 'wait', detail: `only a newer plugin is waiting (${n.why.join('; ')}) and the app was restarted at ${hhmm(Date.parse(day.at(-1)))}; ${Math.round(COOLDOWN_MS / 3600000)} hours between such restarts` };
  const g = await deps.gate();
  if (g.state === 'idle' && !(g.idle_s != null && g.idle_s * 1000 >= cfg.idle_min_ms)) return { status: 'wait', detail: `the laptop was used ${g.idle_s != null ? `${g.idle_s} s` : 'recently'} ago; waiting for ${Math.round(cfg.idle_min_ms / 60000)} minutes with no input (${g.why}); needs: ${n.why.join('; ')}` };
  if (g.state === 'active') return { status: 'wait', detail: `waiting for the laptop to be idle or locked (${g.why}); needs: ${n.why.join('; ')}` };
  if (g.state === 'unknown') return { status: 'wait', detail: `cannot tell whether someone is using the laptop (${g.why})` };
  if (opts.dry_run) return { status: 'would', detail: `would restart the app (${g.state}): ${n.why.join('; ')}` };
  const r = await deps.sh(SCRIPTS.restart({ sigterm: g.state === 'locked', why: `the laptop is back online: ${n.why.join('; ')}`.slice(0, 160) }), 60);
  if (!r.ok) return { status: 'fail', detail: `the restart did not start: ${r.err || r.out.trim().split('\n').at(-1)}` };
  ep.restarts += 1;
  st.restart_log = [...day, iso(now)];
  return { status: 'wait', detail: `restart started (${g.state}): ${n.why.join('; ')}` };
}

async function stepRetire({ cfg, deps, facts, opts }) {
  if (!cfg.retire.length) return { status: 'done', detail: 'nothing to retire' };
  const loaded = new Set((facts.jobs || '').split(','));
  const present = new Set((facts.plists || '').split(','));
  const todo = cfg.retire.filter((r) => loaded.has(r.label) || present.has(r.label));
  if (!todo.length) return { status: 'done', detail: `${cfg.retire.length} already retired` };
  const moved = [], held = [];
  for (const r of todo) {
    if (r.requires_local_job && !(await deps.miniJobRunning(r.requires_local_job))) { held.push(`${r.label} (this Mac's ${r.requires_local_job} is not running yet)`); continue; }
    if (opts.dry_run) { moved.push(`${r.label} (would)`); continue; }
    const x = await deps.sh(SCRIPTS.retire(r.label), 20);
    if (x.ok) moved.push(r.label); else held.push(`${r.label}: ${x.err}`);
  }
  if (opts.dry_run) return { status: 'would', detail: `would retire ${moved.map((m) => m.replace(' (would)', '')).join(', ')}${held.length ? `; holding ${held.join('; ')}` : ''}` };
  if (held.length) return { status: 'wait', detail: `retired ${moved.join(', ') || 'none'}; holding ${held.join('; ')}` };
  return { status: 'done', detail: `retired ${moved.join(', ')}` };
}

async function stepVerify({ cfg, deps, facts }) {
  const r = await deps.sh(SCRIPTS.verify(cfg.mini_device_name), 120);
  const j = parseJsonLine(r.out);
  if (!r.ok || !j) return { status: 'fail', detail: `the laptop's steering check gave no answer: ${r.err || r.out.trim().slice(-120)}` };
  const bad = (j.problems || []).filter((p) => p !== 'service-unread');
  const seen = j.peer ? (j.peer.online ? `it reads this Mac's device online with ${j.peer.activeSessionCount} sessions` : 'it reads this Mac as OFFLINE in Hub') : 'it cannot read Hub\'s service (az sign-in?), so the sight of this Mac is not proven from there';
  const remote = j.remote ? `new sessions start with Remote control ${j.remote.default}` : 'Remote control state unread';
  const hub = `Hub ${bad.length ? `NOT OK (${bad.join(', ')})` : 'connected, tracking every session, under launchd'}`;
  if (bad.length) return { status: 'fail', detail: `${hub}; ${seen}`, info: { remote } };
  if (j.peer && !j.peer.online) return { status: 'wait', detail: `${hub}; ${seen}`, info: { remote } };
  return { status: 'done', detail: `${hub}; ${seen}; ${remote}`, info: { remote, peer: j.peer || null } };
}

async function stepSessions({ cfg, deps, opts }) {
  if (cfg.laptop_sessions_retire === false) return { status: 'done', detail: 'off in the config' };
  if (opts.dry_run) return { status: 'would', detail: 'would bring Shepherd up to date on the laptop, plan its retire duty, and apply only what the plan marks safe (the rest stays, listed)' };
  const e = await deps.sh(SCRIPTS.shepherd(cfg.shepherd_git), 280);
  if (!e.ok) return { status: 'fail', detail: `Shepherd's checkout on the laptop did not update: ${e.err || e.out.trim().split('\n').at(-1)}` };
  const plan = parseJsonLine((await deps.sh(SCRIPTS.retirePlan, 120)).out);
  if (!plan || !Array.isArray(plan.retire)) return { status: 'fail', detail: "Shepherd's retire plan gave no answer on the laptop" };
  if (plan.errors?.length) return { status: 'wait', detail: `Shepherd could not read the laptop's sessions yet (${plan.errors[0]})` };
  const safe = plan.retire.filter((x) => x.what === 'archive');
  const toLand = plan.retire.filter((x) => x.what === 'land');
  const heldOf = (entries) => entries.filter((x) => x.what === 'hold' || x.what === 'land').map((x) => ({ name: x.name || x.id, why: x.why }));
  const describe = (held, plan2) => `${held.length ? `; held, not archived: ${held.map((h) => `${h.name} (${h.why})`).join('; ')}` : ''}${plan2.size?.length ? `; ${plan2.size.length} oversized-history action(s) belong to Shepherd's size watch, not run here` : ''}`;
  const info = (held) => ({ sessionsHeld: held.map((h) => h.name) });
  if (!safe.length && !toLand.length) { const held = heldOf(plan.retire); return { status: 'done', detail: `nothing Shepherd can confirm as finished${describe(held, plan)}`, info: info(held) }; }
  // Applying also runs the size watch, which can message and archive; with anything pending there, only the plan is reported.
  if (plan.size?.length) { const held = heldOf(plan.retire); return { status: 'done', detail: `${safe.length + toLand.length} session(s) could be archived or landed but Shepherd's size watch also has actions pending, so nothing was changed${describe(held, plan)}`, info: info(held) }; }
  const applied = parseJsonLine((await deps.sh(SCRIPTS.retireApply, 120)).out);
  if (!applied || !Array.isArray(applied.retire)) return { status: 'fail', detail: "Shepherd's retire apply gave no answer on the laptop" };
  const planned = new Set(safe.map((x) => x.id));
  const did = applied.retire.filter((x) => x.what === 'archive' && x.done);
  const extra = did.filter((x) => !planned.has(x.id)).length;
  const held = heldOf(applied.retire);
  const tail = `${extra ? `; ${extra} were not in the earlier plan` : ''}${describe(held, { size: [] })}`;
  if (applied.errors?.length) return { status: 'wait', detail: `archived ${did.length}; Shepherd reported: ${applied.errors[0]}${tail}`, info: info(held) };
  return { status: 'done', detail: `archived ${did.length} finished session(s)${did.length ? ` (${did.map((x) => x.name || x.id).slice(0, 5).join(', ')})` : ''}${tail}`, info: info(held) };
}

const EXCLUDED_TITLE = /drain|helper|caretaker|audit|session title/i;

// The mini's live coordinators, from `shepherd sessions --json`: top-level (nothing coordinates or created it), busy right now,
// and not a drain or helper by title. A title with "coordinator" in it wins; otherwise the busy ones. At most three, newest first.
export function pickCoordinators(sessions, max = 3) {
  const live = (Array.isArray(sessions) ? sessions : [])
    .filter((x) => x && x.name && x.activity?.status === 'busy' && !x.coordinator_session_id && !x.creator_session_id && !EXCLUDED_TITLE.test(x.name))
    .sort((a, b) => String(b.activity.last_activity || '').localeCompare(String(a.activity.last_activity || '')));
  const named = live.filter((x) => /coordinator/i.test(x.name));
  return (named.length ? named : live).slice(0, max).map((x) => x.name.trim());
}

export function reportText({ facts, st, cfg, coordinators = [] }) {
  const s = st.epoch.steps;
  const lines = [`Housesitter: the laptop is up (arrived ${hhmm(Date.parse(st.epoch.started))}); you can steer the mini from it.`];
  lines.push(`Laptop: Copilot app ${facts.app || '?'}, ${s.app?.detail || 'app checked'}. ${s.verify?.detail || ''}`);
  if (s.retire?.detail && !/nothing|already/.test(s.retire.detail)) lines.push(`On the laptop: ${s.retire.detail}.`);
  const held = st.epoch.info?.sessionsHeld || [];
  if (held.length) lines.push(`Laptop sessions held back, work not on main yet: ${held.slice(0, 3).join(', ')}${held.length > 3 ? ` and ${held.length - 3} more` : ''}.`);
  else if (/^archived [1-9]/.test(s.sessions?.detail || '')) lines.push(`Laptop sessions: ${s.sessions.detail.split(';')[0]}.`);
  lines.push('All your sessions live on the mini. On the laptop, open them in the Copilot app under Quick Open > "Resume remote session" (Remote control, default github.com account arimendelow), or read and steer them through Agency Hub (`housesitter steer --peer Aris-Mac-Mini`); Ouroboros on Teams works from anywhere.');
  lines.push(coordinators.length ? `Talk to: ${coordinators.join('; ')}.` : 'Live coordinators to talk to: none I am certain of right now.');
  return lines.join('\n');
}

export async function pass(opts, deps, say = () => {}) {
  const cfg = opts.cfg;
  const now = deps.now();
  const out = (m) => { const l = `${iso(now)} laptop-arrival${opts.dry_run ? ' (dry run)' : ''}: ${m}`; say(l); if (!opts.dry_run) deps.log?.(l); };
  const st0 = deps.readState() || { phase: 'down' };
  const st = JSON.parse(JSON.stringify(st0));
  const d = await detect(cfg, st, deps, now);
  if (d.probed) st.last_probe = iso(now);
  if (d.kind === 'down' || d.kind === 'hub-only') {
    const wasUp = st.phase === 'up';
    if (wasUp || !st.down_at) st.down_at = iso(now);
    st.phase = d.kind === 'hub-only' ? 'hub-only' : 'down';
    if (d.kind === 'hub-only') {
      st.hub_only_since = st.hub_only_since || iso(now);
      if (now - Date.parse(st.hub_only_since) >= cfg.blocked_tell_ms && !st.told_hub_only && !opts.dry_run) {
        const t = await deps.tell(`Housesitter: the laptop is online in Agency Hub but its Mac bus does not answer (${d.why}), so I cannot update it. It needs its Mac bus daemon (macd) running there.`);
        st.told_hub_only = t.ok;
      }
    }
    if (wasUp) out(`the laptop went offline: ${d.why}`);
    if (!opts.dry_run) deps.writeState(st);
    out(`${d.kind}: ${d.why}`);
    return { action: d.kind, why: d.why, state: st, plan: describePlan(cfg) };
  }
  if (d.kind === 'up-unchecked') { out(d.why); return { action: 'unchecked', why: d.why, state: st }; }

  const facts = d.facts;
  const boot = facts.boot || null;
  const gapped = st.phase !== 'up' && (!st.epoch || !st.down_at || now - Date.parse(st.down_at) >= cfg.down_gap_ms);
  if (!st.epoch || gapped || (boot && st.epoch.boot && boot !== st.epoch.boot)) {
    st.epoch = newEpoch(now, boot, st.epoch);
    out(`the laptop is back (app ${facts.app || '?'}, up since ${boot ? hhmm(Number(boot) * 1000) : '?'}): starting the arrival steps`);
  }
  st.epoch.boot = st.epoch.boot || boot;
  st.phase = 'up'; delete st.hub_only_since; delete st.told_hub_only; delete st.down_at;

  if (st.epoch.complete) { if (!opts.dry_run) deps.writeState(st); return { action: 'idle', state: st }; }

  const ctx = { cfg, deps, st, now, facts, opts };
  const run = { housesitter: stepHousesitter, app: stepApp, retire: stepRetire, verify: stepVerify, sessions: stepSessions };
  for (const name of STEPS) {
    const prev = stepNote(st, name);
    if (prev.status === 'done') continue;
    if (name === 'report' || name === 'macd') continue;
    if (name !== 'housesitter' && stepNote(st, 'housesitter').status !== 'done' && !opts.dry_run) { setStep(st, name, 'wait', 'waits for the checkout of this tool on the laptop', now); continue; }
    if ((prev.tries || 0) >= cfg.step_tries && prev.status === 'fail') continue;
    let r;
    try { r = await run[name](ctx); } catch (e) { r = { status: 'fail', detail: String(e.message || e).slice(0, 200) }; }
    setStep(st, name, r.status, r.detail, now);
    if (r.info) st.epoch.info = { ...st.epoch.info, ...r.info };
    out(`${name}: ${r.status}: ${r.detail}`);
  }

  // Independent of the app step, which waits for an idle laptop: the bus daemon must not drift meanwhile.
  if (['housesitter', 'verify'].every((n) => stepNote(st, n).status === 'done') && stepNote(st, 'macd').status !== 'done' && !opts.dry_run) {
    if (!cfg.macd_update) setStep(st, 'macd', 'done', 'not configured', now);
    else {
      const before = await macdIdentity(deps, cfg);
      const u = await deps.mac(['macd', cfg.peer, 'update'], 280000);
      let r;
      if (u.code !== 0) r = { status: 'fail', detail: `macd update failed: ${(u.stderr || u.stdout).trim().split('\n').at(-1) || 'no output'}` };
      else {
        // An update that was only acknowledged proves nothing: wait until the daemon runs from another folder or process.
        let now2 = null;
        for (let i = 0; i < cfg.macd_poll_tries; i++) {
          await deps.sleep?.(cfg.macd_poll_ms);
          now2 = await macdIdentity(deps, cfg);
          if (now2 && (!before || now2.dir !== before.dir || now2.pid !== before.pid)) break;
          now2 = null;
        }
        r = now2 ? { status: 'done', detail: `macd updated and answering (${path.basename(now2.dir || '?')}, pid ${now2.pid})` } : { status: 'fail', detail: `macd update was accepted but the laptop's macd still runs ${before ? `${path.basename(before.dir || '?')} (pid ${before.pid})` : 'unseen'} after ${Math.round(cfg.macd_poll_tries * cfg.macd_poll_ms / 1000)} s` };
      }
      setStep(st, 'macd', r.status, r.detail, now);
      out(`macd: ${stepNote(st, 'macd').status}: ${stepNote(st, 'macd').detail}`);
    }
  }
  const core = ['housesitter', 'app', 'retire', 'verify'];
  const allDone = core.every((n) => stepNote(st, n).status === 'done');
  if (allDone && !st.epoch.told.report && !opts.dry_run) {
    let coordinators = [];
    try { coordinators = pickCoordinators(await deps.liveSessions?.()); } catch { /* the line then says none */ }
    const t = await deps.tell(reportText({ facts, st, cfg, coordinators }));
    st.epoch.told.report = t.ok ? iso(now) : null;
    setStep(st, 'report', t.ok ? 'done' : 'fail', t.ok ? 'the agent was told' : `the agent could not be told: ${t.error}`, now);
    out(`report: ${t.ok ? 'told the agent once' : `not delivered (${t.error})`}`);
  } else if (allDone && opts.dry_run) setStep(st, 'report', 'would', 'would tell the agent once', now);
  if (stepNote(st, 'macd').status === 'done' && st.epoch.told.report) { st.epoch.complete = iso(now); out('every step is done for this arrival'); }

  // One message per stuck step, after the grace period.
  const stuck = Object.entries(st.epoch.steps).filter(([n, s]) => ['wait', 'fail'].includes(s.status) && now - Date.parse(s.since || st.epoch.started) >= cfg.blocked_tell_ms && !['report', 'macd'].includes(n));
  const key = stuck.map(([n, s]) => `${n}:${s.status}`).sort().join(',');
  if (stuck.length && key && st.epoch.told.blocked !== key && !opts.dry_run) {
    const t = await deps.tell(`Housesitter: the laptop has been online since ${hhmm(Date.parse(st.epoch.started))} and is not fully ready: ${stuck.map(([n, s]) => `${n} (${s.detail})`).join('; ')}. It keeps trying each minute; nothing is needed from Ari unless a step says so.`);
    if (t.ok) st.epoch.told.blocked = key;
  }
  if (!opts.dry_run) deps.writeState(st);
  return { action: st.epoch.complete ? 'complete' : 'working', state: st, steps: st.epoch.steps };
}

export function renderPass(r) {
  if (r.action === 'down' || r.action === 'hub-only') return `laptop: ${r.action === 'down' ? 'offline' : 'online in Hub, bus silent'}: ${r.why}\nwhen it arrives, in order:\n${(r.plan || []).map((p) => `  - ${p}`).join('\n')}`;
  if (r.action === 'idle') return 'laptop: up; this arrival is already complete';
  const rows = Object.entries(r.steps || {}).map(([n, s]) => `  ${s.status === 'done' ? '✓' : s.status === 'fail' ? '✗' : s.status === 'would' ? '·' : '…'} ${n}: ${s.detail}`);
  return `laptop: up (${r.action})\n${rows.join('\n')}`;
}

// ---------- the launchd agent ----------

export const LABEL = 'bot.ouro.housesitter.laptop-arrival';
export const EVERY_SEC = 60;
