// What each Mac in the fleet says about itself, read from the fleet gist where every Mac publishes a small health record
// (`<machine>.json`, written by whatever runs on that Mac) and turned into one row per Mac: how old its last record is, and
// what is wrong. Read-only: it never changes a Mac or the gist. The pure parts take plain records and a clock, so they run
// without a network; `readFleet` is the one function that reaches GitHub.

import { spawnSync } from 'node:child_process';
import { ghCliToken, gistClient } from './outbox.mjs';
import { OWNER } from './peer.mjs';

export const STALE_MIN = 15;
export const DISK_FLOOR_GB = 20;
export const SWAP_MAX_PCT = 90;
// The same fleet gist the Housesitter plugin reads (HOUSESITTER_FLEET_GIST).
export const DEFAULT_GIST = 'ded3f1d37c2a756becc3333b0e4276b4';

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const round1 = (n) => Math.round(n * 10) / 10;
const round2 = (n) => Math.round(n * 100) / 100;
const finite = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const ageMinutes = (at, now) => finite(Math.max(0, Math.round((now - Date.parse(at)) / 60000)));
const fmtPct = (pct, cap = SWAP_MAX_PCT) => (pct > cap && Math.round(pct) <= cap ? String(round1(pct)) : String(Math.round(pct)));
const shortSession = (id) => (id.length > 12 && /^[0-9a-f-]+$/i.test(id) ? id.slice(0, 8) : id);

const SWAP_UNIT_GB = { B: 1 / (1024 ** 3), K: 1 / (1024 ** 2), M: 1 / 1024, G: 1 };
const GENERIC_DIRS = new Set(['mcp', 'dist', 'build', 'bin', 'src', 'tools', 'lib', 'scripts', 'out', 'plugins']);
const GENERIC_STEMS = new Set(['bootstrap', 'index', 'server', 'main', 'cli', 'web', 'mcp', 'entry', 'app']);
const SKIP_DIR_RE = /^(agency-plugin-|root-\d+|Users|home|opt|usr|local|var|tmp|private|Library|Caches|Application|Support|Cellar|node_modules|\.)/i;
const SHELLS = new Set(['sh', 'bash', 'zsh', 'fish', 'dash']);
const INTERPRETER_RE = /^(node|python[0-9.]*|deno|bun|tsx|npx|uvx?)$/i;
const INTERP_VALUE_FLAGS = new Set(['-r', '--require', '--import', '--loader', '--conditions', '-C']);
const SCRIPT_EXT_RE = /\.(c|m)?[jt]s$|\.py$/i;
const EXT_HOST_RE = /(^|\/)extension_bootstrap\.mjs$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HOST_SESSION_ENV = /(?:^|\s)SESSION_ID=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?=\s|$)/gi;
const AGENT_SESSION_ENV = /\bCOPILOT_AGENT_SESSION_ID=([^\s]+)/;

// Canonical host-health fields on a fleet record (`<machine>.json`):
//   swap:    { used_gb, total_gb, pct? }
//   copilot: { processes, rss_gb, sessions?, mb_per_session?, mcp_by_session?: { [sessionId]: { [server]: count } } }

function normalizeSwap(rec) {
  const raw = rec?.swap ?? rec?.memory?.swap;
  if (!raw || typeof raw !== 'object') return null;
  const usedRaw = finite(raw.used_gb) ?? (finite(raw.used_mb) != null ? raw.used_mb / 1024 : null);
  const totalRaw = finite(raw.total_gb) ?? (finite(raw.total_mb) != null ? raw.total_mb / 1024 : null);
  const pctRaw = finite(raw.pct);
  if (usedRaw == null && totalRaw == null && pctRaw == null) return null;
  const used_gb = usedRaw == null ? null : (finite(raw.used_gb) != null ? usedRaw : round1(usedRaw));
  const total_gb = totalRaw == null ? null : (finite(raw.total_gb) != null ? totalRaw : round1(totalRaw));
  const pct = pctRaw != null ? round1(pctRaw) : (usedRaw != null && totalRaw != null ? (totalRaw > 0 ? round1((usedRaw / totalRaw) * 100) : 0) : null);
  return { used_gb, total_gb, pct };
}

function normalizeCopilot(rec) {
  const raw = rec?.copilot;
  if (!raw || typeof raw !== 'object') return null;
  const processes = finite(raw.processes);
  const rss_gb = finite(raw.rss_gb);
  const sessions = finite(raw.sessions);
  const mbExplicit = finite(raw.mb_per_session);
  const mb_per_session = mbExplicit != null
    ? Math.round(mbExplicit)
    : (rss_gb != null && sessions != null && sessions > 0 ? Math.round((rss_gb * 1024) / sessions) : null);
  const duplicate_mcp_sessions = [];
  if (raw.mcp_by_session && typeof raw.mcp_by_session === 'object') {
    for (const session of Object.keys(raw.mcp_by_session).sort()) {
      const servers = raw.mcp_by_session[session];
      if (!servers || typeof servers !== 'object') continue;
      const dups = Object.keys(servers).sort().filter((k) => {
        const n = finite(servers[k]);
        return n != null && n > 1;
      });
      if (dups.length) {
        duplicate_mcp_sessions.push({ session, servers: Object.fromEntries(dups.map((k) => [k, servers[k]])) });
      }
    }
  }
  if (processes == null && rss_gb == null && sessions == null && mb_per_session == null && !raw.mcp_by_session) return null;
  return { processes, rss_gb, sessions, mb_per_session, duplicate_mcp_sessions };
}

function normalizeSync(sync, now) {
  const held = Array.isArray(sync?.held) ? sync.held.filter((h) => h?.name).map(({ name, version, newest, since, why }) => ({
    name, version, newest, since, why, age_min: ageMinutes(since, now),
  })) : [];
  const unsent = sync?.unsent ? { why: sync.unsent.why, issues: sync.unsent.issues } : null;
  return held.length || unsent ? { held, unsent } : null;
}

/** Parse macOS `sysctl vm.swapusage` output into `{ used_gb, total_gb, pct }`, or null when unreadable. */
export function parseSwapUsage(out) {
  const text = String(out || '');
  const tot = /total\s*=\s*([\d.]+)\s*([BKMG])(?:i?B)?\b/i.exec(text);
  const used = /used\s*=\s*([\d.]+)\s*([BKMG])(?:i?B)?\b/i.exec(text);
  if (!tot || !used) return null;
  const totalGb = Number(tot[1]) * SWAP_UNIT_GB[tot[2].toUpperCase()];
  const usedGb = Number(used[1]) * SWAP_UNIT_GB[used[2].toUpperCase()];
  if (!Number.isFinite(totalGb) || !Number.isFinite(usedGb) || totalGb < 0 || usedGb < 0) return null;
  const pct = totalGb > 0 ? round1((usedGb / totalGb) * 100) : 0;
  return { used_gb: round1(usedGb), total_gb: round1(totalGb), pct };
}

function splitCommandEnv(line) {
  const s = String(line || '').trim();
  const idx = s.search(/\s+[A-Z_][A-Z0-9_]*=/);
  return idx > 0 ? { cmd: s.slice(0, idx).trim(), env: s.slice(idx).trim() } : { cmd: s, env: '' };
}

function splitArgv(cmd) {
  const raw = cmd.trim().split(/\s+/).filter(Boolean);
  const out = [];
  for (const tok of raw) {
    // Rejoin macOS paths split on spaces inside `.app/` bundles or `Application Support/`.
    if (out.length && out[out.length - 1].startsWith('/') && (/^[^/\s-]+\.(app|framework)\//i.test(tok) || /^Support\//i.test(tok))) {
      out[out.length - 1] += ` ${tok}`;
    } else {
      out.push(tok);
    }
  }
  return out;
}

function mcpServerName(argv) {
  if (!argv.length) return null;
  const base0 = argv[0].split('/').pop() || '';
  if (!base0 || base0.startsWith('(') || base0 === 'copilot' || base0 === 'copilot-runtime' || SHELLS.has(base0)) return null;
  if (argv.some((a) => EXT_HOST_RE.test(a))) return null;
  if (base0 === 'agency' && argv[1] === 'mcp') {
    if (argv[2] === 'native' && argv[3]) return argv[3];
    if (argv[2]) return argv[2];
  }
  if (INTERPRETER_RE.test(base0)) {
    for (let i = 1; i < argv.length; i++) {
      const a = argv[i];
      if (a === '-m' && argv[i + 1]) return argv[i + 1];
      if (a === '-e' || a === '-c' || a === '--eval') return null;
      if (INTERP_VALUE_FLAGS.has(a)) { i++; continue; }
      if (a.startsWith('-')) continue;
      const segs = a.split('/').filter((s) => s && s !== '.');
      if (!segs.length) return null;
      const stem = segs[segs.length - 1].replace(SCRIPT_EXT_RE, '');
      const parents = segs.slice(0, -1).filter((s) => !GENERIC_DIRS.has(s) && !SKIP_DIR_RE.test(s));
      if (parents.length && GENERIC_STEMS.has(stem)) return `${parents[parents.length - 1]}/${stem}`;
      return stem;
    }
    return null;
  }
  return base0.replace(SCRIPT_EXT_RE, '');
}

function parsePsInput(psInput) {
  if (Array.isArray(psInput)) {
    return psInput.map((r) => ({
      pid: Number(r.pid),
      ppid: Number(r.ppid),
      rssKb: Number(r.rssKb ?? r.rss_kb ?? r.rss ?? 0),
      command: String(r.command ?? ''),
    })).filter((r) => Number.isFinite(r.pid) && Number.isFinite(r.ppid));
  }
  const rows = [];
  for (const line of String(psInput || '').split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), rssKb: Number(m[3]), command: m[4] });
  }
  return rows;
}

/**
 * Summarize Copilot processes and per-session MCP server children from `ps eww -axo pid=,ppid=,rss=,command=` output
 * (or pre-parsed rows). Keys MCP children by `COPILOT_AGENT_SESSION_ID`, never per runtime, so shared runtimes
 * hosting many sessions each with one MCP set are reported as healthy.
 */
export function summarizeCopilotProcesses(psInput, { sessions: explicitSessions } = {}) {
  const rows = parsePsInput(psInput).map((r) => {
    const { cmd, env } = splitCommandEnv(r.command);
    const argv = splitArgv(cmd);
    const base0 = argv[0] ? argv[0].split('/').pop() : '';
    const isExtHost = argv.some((a) => EXT_HOST_RE.test(a));
    return { ...r, cmd, env, argv, base0, isExtHost };
  });

  const runtimePids = new Set();
  let processes = 0;
  let totalRssKb = 0;

  for (const r of rows) {
    if (r.base0 === 'copilot' || r.base0 === 'copilot-runtime') {
      processes += 1;
      if (Number.isFinite(r.rssKb) && r.rssKb > 0) totalRssKb += r.rssKb;
      if (r.base0 === 'copilot-runtime' || !r.isExtHost) runtimePids.add(r.pid);
    }
  }

  const sessionIds = new Set();
  const bySession = new Map();

  for (const r of rows) {
    if (!runtimePids.has(r.ppid)) continue;
    const envText = r.env || r.command;
    if (r.isExtHost) {
      // Extension hosts carry an undashed COPILOT_AGENT_SESSION_ID; the last SESSION_ID names their session.
      const hostSid = [...envText.matchAll(HOST_SESSION_ENV)].pop()?.[1]
        || (UUID_RE.test(AGENT_SESSION_ENV.exec(envText)?.[1] || '') ? AGENT_SESSION_ENV.exec(envText)[1] : null);
      if (hostSid) sessionIds.add(hostSid);
      continue;
    }
    const sid = AGENT_SESSION_ENV.exec(envText)?.[1];
    if (!sid) continue;
    const server = mcpServerName(r.argv);
    if (!server) continue;
    sessionIds.add(sid);
    let counts = bySession.get(sid);
    if (!counts) { counts = new Map(); bySession.set(sid, counts); }
    counts.set(server, (counts.get(server) || 0) + 1);
  }

  const mcp_by_session = {};
  for (const sid of [...bySession.keys()].sort()) {
    const counts = bySession.get(sid);
    mcp_by_session[sid] = Object.fromEntries([...counts.keys()].sort().map((k) => [k, counts.get(k)]));
  }

  const rssGbRaw = totalRssKb / (1024 * 1024);
  const rss_gb = totalRssKb === 0 ? 0 : (rssGbRaw < 1 ? round2(rssGbRaw) : round1(rssGbRaw));
  const sessions = finite(explicitSessions) != null ? explicitSessions : sessionIds.size;
  const mb_per_session = sessions > 0 ? Math.round((totalRssKb / 1024) / sessions) : null;
  return { processes, rss_gb, sessions, mb_per_session, mcp_by_session };
}

const runLocal = (cmd, args) => {
  const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 1 << 28, timeout: 30000 });
  return r.status === 0 ? r.stdout : null;
};

/** Sample this host's `{ swap, copilot }` health fields in the canonical fleet record shape. */
export function sampleHostHealth({ exec = runLocal, platform = process.platform } = {}) {
  const swapOut = platform === 'darwin' ? exec('/usr/sbin/sysctl', ['vm.swapusage']) : null;
  const psOut = exec('/bin/ps', ['eww', '-axo', 'pid=,ppid=,rss=,command=']);
  return {
    swap: swapOut != null ? parseSwapUsage(swapOut) : null,
    copilot: psOut != null ? summarizeCopilotProcesses(psOut) : null,
  };
}

/** What is wrong in one health record, as short sentences; empty when it is healthy. `alwaysOn` names the Macs that must never sleep. */
export function problems(rec, { diskFloorGb = DISK_FLOOR_GB, swapMaxPct = SWAP_MAX_PCT, alwaysOn = [] } = {}) {
  const p = [];
  if (rec.panic?.this_boot) p.push(`booted after a kernel panic (${rec.panic.latest ?? 'no report named'})`);
  if (rec.hub && rec.hub.connected === false) p.push('agent hub not connected');
  for (const d of rec.drains || []) if (!d.ok) p.push(`drain ${d.name}: ${d.loaded === false ? 'not loaded' : `${d.detectors} detectors`}`);
  const free = rec.disk?.free_gb;
  if (free != null && free < diskFloorGb) p.push(`disk ${free} GB free, below ${diskFloorGb} GB`);
  const swap = normalizeSwap(rec);
  if (swap?.pct != null && swap.pct > swapMaxPct) {
    const pctText = fmtPct(swap.pct, swapMaxPct);
    const amount = swap.used_gb != null && swap.total_gb != null ? `${swap.used_gb}/${swap.total_gb} GB (${pctText}%)` : `${pctText}%`;
    p.push(`swap ${amount}, above ${swapMaxPct}%`);
  }
  const copilot = normalizeCopilot(rec);
  if (copilot?.duplicate_mcp_sessions.length) {
    const shown = copilot.duplicate_mcp_sessions.slice(0, 3);
    for (const d of shown) {
      const list = Object.entries(d.servers).map(([name, n]) => `${name}×${n}`).join(', ');
      p.push(`session ${shortSession(d.session)} has duplicate MCP children: ${list}`);
    }
    const extra = copilot.duplicate_mcp_sessions.length - shown.length;
    if (extra > 0) p.push(`${plural(extra, 'more session')} with duplicate MCP children`);
  }
  if (alwaysOn.includes(rec.machine) && rec.power && !rec.power.caffeinate) p.push('no caffeinate assertion, so it can sleep');
  if (rec.thermal?.warning || (rec.thermal?.speed_limit != null && rec.thermal.speed_limit < 80)) p.push(`throttling for heat (CPU speed limit ${rec.thermal.speed_limit ?? '?'}%)`);
  if (rec.tokens?.az === false) p.push('az is signed out');
  if (rec.tokens?.gh_personal === false) p.push('gh is signed out of the personal account');
  const missing = rec.usb?.missing || [];
  if (missing.length) p.push(`${plural(missing.length, 'USB device')} missing: ${missing.map((d) => `${d.name}${d.why?.length ? ` (${d.why.join(', ')})` : ''}`).join('; ')}`);
  if (rec.net && rec.net.default_if === null) p.push('no network route');
  if (rec.alerts?.length) p.push(`${plural(rec.alerts.length, 'system alert')} waiting for a person`);
  if (rec.sync?.unsent) {
    const { why, issues } = rec.sync.unsent;
    const message = Array.isArray(issues) ? issues.join('; ') : issues;
    p.push(`fleet sync alert unsent${why ? ` (${why})` : ''}${message ? `: ${message}` : ''}`);
  }
  return p;
}

/** The health records in a gist body (`{ files }`): every `<name>.json` file that holds a record with a `machine` and an `at`. */
export function beatsFromGist(gist) {
  const beats = {};
  for (const [file, f] of Object.entries(gist?.files || {})) {
    if (!file.endsWith('.json')) continue;
    let rec;
    try { rec = JSON.parse(f.content); } catch { continue; }
    if (rec && typeof rec.machine === 'string' && typeof rec.at === 'string') beats[rec.machine] = rec;
  }
  return beats;
}

/** One row per machine, sorted by name. */
export function fleetRows(beats, { now = Date.now(), staleMin = STALE_MIN, diskFloorGb, swapMaxPct, alwaysOn } = {}) {
  return Object.keys(beats).sort().map((name) => {
    const b = beats[name];
    const age = ageMinutes(b.at, now);
    const sync = normalizeSync(b.sync, now);
    const issues = problems(b, { diskFloorGb, swapMaxPct, alwaysOn });
    const stale = age == null || age > staleMin;
    if (stale) issues.unshift(age == null ? 'its last record has no usable time' : `last record ${age} min old; the Mac is off, asleep or cannot publish`);
    return {
      name, age_min: age, stale, healthy: issues.length === 0,
      uptime_min: b.uptime_min ?? null, disk_free_gb: b.disk?.free_gb ?? null,
      swap: normalizeSwap(b),
      copilot: normalizeCopilot(b),
      screen: b.screen ? (b.screen.locked ? 'locked' : `unlocked, idle ${b.screen.idle_sec} s`) : null,
      accounts: b.app_accounts || [], issues,
      ...(sync ? { sync } : {}),
    };
  });
}

const span = (m) => (m == null ? '?' : m < 120 ? `${m} min` : m < 2880 ? `${Math.round(m / 60)} h` : `${Math.round(m / 1440)} d`);

function renderSwap(s) {
  if (!s) return null;
  if (s.used_gb != null && s.total_gb != null) return `swap ${s.used_gb}/${s.total_gb} GB${s.pct != null ? ` (${fmtPct(s.pct)}%)` : ''}`;
  if (s.pct != null) return `swap ${fmtPct(s.pct)}%`;
  return null;
}

function renderCopilot(c) {
  if (!c) return null;
  const parts = [];
  if (c.processes != null) parts.push(plural(c.processes, 'proc'));
  if (c.rss_gb != null) parts.push(`${c.rss_gb} GB`);
  if (c.sessions != null && c.sessions > 0) parts.push(plural(c.sessions, 'session'));
  const per = c.mb_per_session != null ? ` (~${c.mb_per_session} MB/session)` : '';
  return parts.length || per ? `copilot: ${parts.join(' · ')}${per}`.trim() : null;
}

function renderHold(h) {
  const since = h.since ? ` since ${h.since}` : '';
  const age = h.age_min == null ? '' : ` (${span(h.age_min)} ago)`;
  return `    ${h.name} held at ${h.version ?? '?'} (newest ${h.newest ?? '?'})${since}${age}${h.why ? `: ${h.why}` : ''}`;
}

/** The rows as lines for a person. */
export function renderFleet(rows) {
  if (!rows.length) return ['No health records in the fleet gist. Whatever runs on each Mac publishes `<machine>.json` there; check HOUSESITTER_FLEET_GIST.'];
  return rows.flatMap((r) => {
    const swap = renderSwap(r.swap);
    const copilot = renderCopilot(r.copilot);
    return [
      `${r.healthy ? '○' : '●'} ${r.name.padEnd(16)} record ${span(r.age_min)} ago · up ${span(r.uptime_min)} · disk ${r.disk_free_gb ?? '?'} GB free${swap ? ` · ${swap}` : ''}${r.screen ? ` · screen ${r.screen}` : ''}`,
      ...(copilot ? [`    ${copilot}`] : []),
      ...(r.accounts.length ? [`    app accounts: ${r.accounts.join(', ')}`] : []),
      ...(r.sync?.held || []).map(renderHold),
      ...(r.issues.length ? r.issues.map((i) => `    ⚠ ${i}`) : ['    healthy']),
    ];
  });
}

export const fleetGistId = (env = process.env) => env.HOUSESITTER_FLEET_GIST || DEFAULT_GIST;

/** The gist client for the fleet gist, with gh's token for the gist's owner (reads and writes). */
export function fleetClient({ user = process.env.HOUSESITTER_FLEET_USER || OWNER, token, fetchFn } = {}) {
  return gistClient({ token: token ?? (() => ghCliToken(spawnSync, { user })), ...(fetchFn ? { fetchFn } : {}) });
}

/** Reads the fleet gist's records. The token is gh's for `user`, because GitHub limits gist reads per token. */
export async function readFleet({ gistId = process.env.HOUSESITTER_FLEET_GIST || DEFAULT_GIST, user = process.env.HOUSESITTER_FLEET_USER || OWNER, token, fetchFn } = {}) {
  const gh = gistClient({ token: token ?? (() => ghCliToken(spawnSync, { user })), ...(fetchFn ? { fetchFn } : {}) });
  const r = await gh.get(gistId);
  return beatsFromGist(r.body);
}
