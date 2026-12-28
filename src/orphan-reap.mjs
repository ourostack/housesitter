// Part of `housesitter restart-copilot --disk-prune` (every 10 minutes, no model turns): end the headless browsers and dev servers that
// agent lanes leave running after the lane's own process has gone.
// A lane starts a browser or a dev server through a shell it owns. When the shell exits, the child is adopted by launchd (parent
// pid 1) and nothing ever stops it, so a day of lanes leaves gigabytes of orphaned Chromium, Edge, vite and http.server behind.
// A process is reaped only when all of these hold: its parent is launchd (ppid === 1); it matches a Playwright/automation headless
// browser binary or lane-scratch pattern below (never normal Chrome, Edge, Safari, or system WebKit); it has run longer than the
// minimum age (default 900 s / 15 min for orphaned Playwright browsers, 2 h for throwaway profiles, 3 h for dev servers); and, for
// a dev server or a browser that was not itself started with a throwaway profile, its working folder is a worktree or scratch
// folder, never a repository checkout someone works in. The whole tree under it goes with it: SIGTERM first, then a short grace
// window and SIGKILL fallback for Chromium processes that ignore SIGTERM. A process whose parent is alive is never touched.
// Config (top level of config.json):
//   "orphan_reap": { "enabled": true, "playwright_min_seconds": 900, "browser_min_hours": 2, "server_min_hours": 3, "kill_grace_ms": 2500, "exclude": ["extra regex never reaped"] }
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { iso, readJson, writeJson } from './recovery.mjs';

export const OR = { browserHours: 2, playwrightMinSec: 900, serverHours: 3, killGraceMs: 2500 };

// Binary paths that exclusively belong to Playwright / automation headless browsers (Chromium, Firefox, WebKit,
// chrome-headless-shell, Google Chrome for Testing). System WebKit services (/System/Library/Frameworks/WebKit.framework/...)
// and regular user browsers (/Applications/Google Chrome.app, /Applications/Microsoft Edge.app, Safari) never match these.
export const PLAYWRIGHT_BINARY_PATTERNS = [
  '(?:^|[\\s/])ms-playwright/',
  '(?:^|[\\s/])chrome-headless-shell(?:\\b|\\s|$)',
  'Google Chrome for Testing(?:\\.app| Helper|/|\\s|$)',
  '/webkit-[0-9]+/(?:pw_run\\.sh|Playwright\\.app|minibrowser-)',
];

// Browsers a lane drives: a throwaway profile, or the test browsers Playwright installs (Chromium, Firefox and WebKit, which
// carries its own WebKit.framework, so its helper processes match by path). The system WebKit services
// (/System/Library/Frameworks/WebKit.framework/.../com.apple.WebKit.WebContent) belong to an app such as Safari, Mail or the
// Copilot app, are adopted by launchd from birth and are never matched here.
export const BROWSER_PATTERNS = [
  '--user-data-dir=\\S*(github-browser-|playwright[^/ ]*profile|puppeteer_dev)',
  ...PLAYWRIGHT_BINARY_PATTERNS,
];

// Servers a lane starts to look at its own work.
export const SERVER_PATTERNS = [
  '\\bpython[0-9.]*\\s+-m\\s+http\\.server\\b|/Python\\s+-m\\s+http\\.server\\b',
  '\\bvite(\\.js|\\s|$)',
  '\\bnext\\s+(dev|start)\\b',
  '\\bnode\\s+(\\S+/)?test/serve\\.mjs\\b',
  '\\bnode\\b.*\\s(\\S+/)?src/daemon/main\\.mjs\\b',
  '\\bhttp-server\\b',
  '\\bwebpack(-dev-server)?\\s+serve\\b',
];

// Never reaped, whatever else matches.
export const DEFAULT_EXCLUDES = [
  '/Copilot[^/ ]*\\.app/',
  '\\bcopilot-runtime\\b',
  '(^|/)copilot(\\s|$)',
  '(^|/)agency[^/ ]*(\\s|$)',
  'bin/(housesitter|shepherd)(\\.mjs)?(\\s|$)',
  '/(housesitter|shepherd)/(current|releases)/',
  '^/(System|usr/libexec|usr/sbin|sbin|Library/Apple)/',
  '/Applications/Safari\\.app/',
  '/Applications/Microsoft Teams\\.app/',
];

// A scratch folder: a git worktree, a lane's scratch checkout, or a temp folder. A main checkout is not.
export const SCRATCH_CWD = /(-worktrees?\/|\.noindex(\/|$)|\/copilot-worktrees\/|-wt[0-9]*(\/|$)|^\/(private\/)?(tmp|var\/folders)\/)/;

const compile = (xs) => xs.map((x) => new RegExp(x, 'i'));
const PLAYWRIGHT_BINARY_RE = compile(PLAYWRIGHT_BINARY_PATTERNS);
const NON_BROWSER_CLI_RE = /^\s*(?:\S+\/)?(?:node|python[0-9.]*|grep|egrep|fgrep|rg|tail|head|less|more|cat|vi|vim|nvim|git|ps|lsof)\b/i;
const AUTOMATION_FLAG_RE = /(?:^|\s)(?:--test-type=webdriver|--remote-debugging-pipe)(?=\s|$)/i;
const PLAYWRIGHT_USER_DATA_DIR_RE = /(?:^|\s)--user-data-dir=(?:"[^"]*playwright[^"]*"|'[^']*playwright[^']*'|\S*playwright\S*)/i;

// Pure: true only for a Playwright / automation headless browser command (ms-playwright/, chrome-headless-shell,
// Google Chrome for Testing, Playwright WebKit, or --test-type=webdriver / --remote-debugging-pipe paired with a Playwright
// --user-data-dir). Never matches regular Chrome, Edge, Safari, system WebKit, or non-browser CLI tools.
export function isPlaywrightBrowserCommand(command) {
  const cmd = String(command || '');
  if (!cmd.trim()) return false;
  const execPart = cmd.split(/\s--/, 1)[0];
  if (NON_BROWSER_CLI_RE.test(execPart) || /\/Safari\.app\//i.test(execPart)) return false;
  if (PLAYWRIGHT_BINARY_RE.some((r) => r.test(execPart))) return true;
  return AUTOMATION_FLAG_RE.test(cmd) && PLAYWRIGHT_USER_DATA_DIR_RE.test(cmd);
}

export function settings(cfg = {}) {
  const c = cfg.orphan_reap || {};
  const pos = (v) => (Number(v) > 0 ? Number(v) : null);
  const hours = (v, d) => (pos(v) ?? d);
  const browserMs = pos(c.browser_min_seconds) != null
    ? pos(c.browser_min_seconds) * 1000
    : hours(c.browser_min_hours, OR.browserHours) * 3_600_000;
  const playwrightMs = pos(c.playwright_min_seconds) != null
    ? pos(c.playwright_min_seconds) * 1000
    : pos(c.browser_min_seconds) != null
      ? pos(c.browser_min_seconds) * 1000
      : pos(c.browser_min_hours) != null
        ? pos(c.browser_min_hours) * 3_600_000
        : OR.playwrightMinSec * 1000;
  const killGraceMs = c.kill_grace_ms != null && Number.isFinite(Number(c.kill_grace_ms)) && Number(c.kill_grace_ms) >= 0
    ? Number(c.kill_grace_ms)
    : OR.killGraceMs;
  return {
    enabled: c.enabled !== false,
    browserMs,
    playwrightMs,
    serverMs: hours(c.server_min_hours, OR.serverHours) * 3_600_000,
    killGraceMs,
    browsers: compile(BROWSER_PATTERNS),
    servers: compile(SERVER_PATTERNS),
    excludes: compile([...DEFAULT_EXCLUDES, ...(c.exclude || [])]),
  };
}

// `ps` elapsed time: [[dd-]hh:]mm:ss, in milliseconds.
export function parseEtime(text) {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(String(text).trim());
  if (!m) return null;
  const [, d = 0, h = 0, mm, s] = m;
  return (((Number(d) * 24 + Number(h)) * 60 + Number(mm)) * 60 + Number(s)) * 1000;
}

// Pure: parse `ps -ww -U <uid> -o pid=,ppid=,etime=,rss=,command=` output into process records.
export function parsePsTable(text) {
  const out = [];
  for (const l of String(text || '').split(/\r?\n/)) {
    const m = l.match(/^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\d+)\s+(.*)$/);
    const ageMs = m ? parseEtime(m[3]) : null;
    if (m && ageMs !== null) {
      out.push({
        pid: Number(m[1]),
        ppid: Number(m[2]),
        etime: m[3],
        ageMs,
        ageSec: Math.floor(ageMs / 1000),
        rssKb: Number(m[4]),
        command: m[5],
      });
    }
  }
  return out;
}

// Pure: select truly orphaned (ppid === 1) Playwright / automation headless browser process trees older than minAgeSec
// (default 900 s / 15 min). Live parented browsers (ppid !== 1), normal user Chrome/Edge/Safari, excluded runtimes,
// protected PIDs, and young processes (< minAgeSec) are never selected.
export function selectOrphanBrowsers(procs, { minAgeSec = OR.playwrightMinSec, protectedPids = new Set(), exclude = [] } = {}) {
  const minAgeMs = (Number(minAgeSec) > 0 ? Number(minAgeSec) : OR.playwrightMinSec) * 1000;
  const excludes = compile([...DEFAULT_EXCLUDES, ...exclude]);
  const kids = new Map();
  for (const p of procs) { if (!kids.has(p.ppid)) kids.set(p.ppid, []); kids.get(p.ppid).push(p); }
  const excluded = (p) => protectedPids.has(p.pid) || excludes.some((r) => r.test(p.command));
  const ageOf = (p) => (Number.isFinite(p.ageMs) ? p.ageMs : Number(p.ageSec) * 1000);
  const tree = (p, out = []) => { out.push(p); for (const k of kids.get(p.pid) || []) tree(k, out); return out; };
  const picked = [];
  const covered = new Set();
  for (const p of [...procs].sort((a, b) => ageOf(b) - ageOf(a))) {
    if (p.ppid !== 1 || p.pid <= 1 || covered.has(p.pid) || excluded(p)) continue;
    const ageMs = ageOf(p);
    if (!Number.isFinite(ageMs) || ageMs < minAgeMs) continue;
    if (!isPlaywrightBrowserCommand(p.command)) continue;
    const members = tree(p);
    if (members.some(excluded)) continue;
    for (const m of members) covered.add(m.pid);
    const rssKb = members.reduce((a, m) => a + (m.rssKb || 0), 0);
    picked.push({
      root: p,
      pid: p.pid,
      ppid: p.ppid,
      kind: 'browser',
      ageMs,
      ageSec: Math.floor(ageMs / 1000),
      pids: members.map((m) => m.pid),
      rssKb,
      rssMb: Math.round(rssKb / 1024),
      command: p.command,
    });
  }
  return picked;
}

// Pure: which process trees to end. `procs`: [{ pid, ppid, ageMs, rssKb, command }]; `cwdOf(pid)`: a process's working folder or null;
// `protectedPids`: this process and its ancestors. Returns [{ root, kind, pids, rssKb }], one per orphaned root.
export function pickOrphans(procs, s, cwdOf = () => null, protectedPids = new Set()) {
  const kids = new Map();
  for (const p of procs) { if (!kids.has(p.ppid)) kids.set(p.ppid, []); kids.get(p.ppid).push(p); }
  const excluded = (p) => protectedPids.has(p.pid) || s.excludes.some((r) => r.test(p.command));
  const tree = (p, out = []) => { out.push(p); for (const k of kids.get(p.pid) || []) tree(k, out); return out; };
  const picked = [];
  const covered = new Set();
  // The oldest roots first, so a server's npm wrapper takes its child with it and the child is not listed again.
  for (const p of [...procs].sort((a, b) => b.ageMs - a.ageMs)) {
    if (p.ppid !== 1 || p.pid <= 1 || covered.has(p.pid) || excluded(p)) continue;
    const members = tree(p);
    if (members.some(excluded)) continue;
    const playwright = members.some((m) => isPlaywrightBrowserCommand(m.command));
    const browser = playwright || members.some((m) => s.browsers.some((r) => r.test(m.command)));
    const server = !browser && members.some((m) => s.servers.some((r) => r.test(m.command)));
    if (!browser && !server) continue;
    const minMs = playwright ? (s.playwrightMs ?? OR.playwrightMinSec * 1000) : browser ? s.browserMs : s.serverMs;
    if (p.ageMs < minMs) continue;
    if (server || (!isPlaywrightBrowserCommand(p.command) && !s.browsers.some((r) => r.test(p.command)))) {
      const cwd = members.map((m) => cwdOf(m.pid)).find(Boolean);
      if (!cwd || !SCRATCH_CWD.test(cwd.endsWith('/') ? cwd : `${cwd}/`)) continue;
    }
    for (const m of members) covered.add(m.pid);
    picked.push({ root: p, kind: browser ? 'browser' : 'server', pids: members.map((m) => m.pid), rssKb: members.reduce((a, m) => a + (m.rssKb || 0), 0) });
  }
  return picked;
}

const run = (cmd, args) => spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 1 << 26, timeout: 15000 });

export function listProcesses(uid = process.getuid()) {
  const r = run('/bin/ps', ['-ww', '-U', String(uid), '-o', 'pid=,ppid=,etime=,rss=,command=']);
  return parsePsTable(r.stdout);
}

// This report is observational only: a pipe being absent has not been shown to identify a stale host.
export function parseExtensionPs(text) {
  const rows = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(\d+)\s+([A-Za-z]{3}\s+[A-Za-z]{3}\s+\d+\s+\d\d:\d\d:\d\d\s+\d{4})\s+(.*)$/.exec(line);
    if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), start: m[3].replace(/\s+/g, ' '), command: m[4] });
  }
  return rows;
}

function pipeTable(result) {
  if (!result || result.status !== 0 || result.stderr) return null;
  const lines = String(result.stdout || '').trim().split(/\r?\n/);
  const headers = lines.shift()?.trim().split(/\s+/) || [];
  const fd = headers.indexOf('FD'), type = headers.indexOf('TYPE'), device = headers.indexOf('DEVICE'), name = headers.indexOf('NAME');
  if ([fd, type, device, name].some((i) => i < 0)) return null;
  const rows = [];
  for (const line of lines) {
    const fields = line.trim().split(/\s+/);
    if (fields.length <= device) return null;
    rows.push({ fd: fields[fd], type: fields[type], device: fields[device], name: fields.slice(device + 1).find((v) => v.startsWith('->')) });
  }
  return rows.length ? rows : null;
}

export function realExtensionReportDeps() {
  return {
    processes: () => {
      const r = spawnSync('/bin/ps', ['-ww', '-U', String(process.getuid()), '-o', 'pid=,ppid=,lstart=,command='], {
        encoding: 'utf8', maxBuffer: 1 << 26, timeout: 15000, env: { ...process.env, LC_ALL: 'C' },
      });
      const rows = r.status === 0 && !r.stderr ? parseExtensionPs(r.stdout) : [];
      return rows.length ? rows : null;
    },
    lsof: (pid, stdio) => run('/usr/sbin/lsof', ['-nP', '-a', '-p', String(pid), ...(stdio ? ['-d', '0-2'] : [])]),
  };
}

export function reportExtensionHosts({ processes, lsof }, say = () => {}) {
  const snapshot = processes();
  if (!Array.isArray(snapshot)) {
    say('extension hosts: process table unreadable');
    return { hosts: [], error: 'process table unreadable' };
  }
  const candidates = snapshot.filter((p) => /(?:^|\/)(?:copilot|node)\s+(?:\S+\/)?extension_bootstrap\.mjs(?:\s|$)/.test(p.command));
  const parents = new Map();
  const read = (pid, stdio) => {
    try { return pipeTable(lsof(pid, stdio)); } catch { return null; }
  };
  const observations = candidates.map((host) => {
    if (!parents.has(host.ppid)) parents.set(host.ppid, read(host.ppid, false));
    return { host, parent: parents.get(host.ppid), files: read(host.pid, true) };
  });
  const fresh = processes();
  const before = new Map(snapshot.map((p) => [p.pid, p]));
  const after = new Map((Array.isArray(fresh) ? fresh : []).map((p) => [p.pid, p]));
  const unchanged = (pid) => {
    const a = before.get(pid), b = after.get(pid);
    return a && b && a.ppid === b.ppid && a.start === b.start && a.command === b.command;
  };
  const hosts = observations.map(({ host, parent, files }) => {
    const reliable = unchanged(host.pid) && unchanged(host.ppid) && parent && files
      && parent.every((p) => p.type !== 'PIPE' || /^0x[0-9a-f]+$/i.test(p.device));
    const status = (fd) => {
      if (!reliable) return 'unreadable';
      const matches = files.filter((p) => new RegExp(`^${fd}[rwu]?$`).test(p.fd));
      const peer = matches.length === 1 && matches[0].type === 'PIPE' && /^->(0x[0-9a-f]+)$/i.exec(matches[0].name)?.[1];
      if (!peer) return 'unreadable';
      return parent.some((p) => p.type === 'PIPE' && p.device.toLowerCase() === peer.toLowerCase()) ? 'held' : 'not held';
    };
    return { pid: host.pid, ppid: host.ppid, start: host.start, stdin: status(0), stdout: status(1) };
  });
  for (const h of hosts) say(`extension host pid ${h.pid}, parent ${h.ppid}, started ${h.start}: stdin ${h.stdin}, stdout ${h.stdout}`);
  if (!hosts.length) say('extension hosts: none found');
  return { hosts };
}

const defaultKill = (pid, signal = 'SIGTERM') => {
  try {
    process.kill(pid, signal);
    return true;
  } catch (e) {
    if (signal === 0 && e?.code === 'EPERM') return true;
    return false;
  }
};
const defaultAlive = (pid) => defaultKill(pid, 0);
const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function realReapDeps({ state, cfgLoad } = {}) {
  return {
    now: () => Date.now(),
    procs: () => listProcesses(),
    self: () => process.pid,
    cwd: (pid) => {
      const r = run('/usr/sbin/lsof', ['-a', '-d', 'cwd', '-p', String(pid), '-Fn']);
      return String(r.stdout || '').split('\n').find((l) => l.startsWith('n'))?.slice(1) || null;
    },
    kill: (pid, signal = 'SIGTERM') => defaultKill(pid, signal),
    isAlive: (pid) => defaultAlive(pid),
    sleep: (ms) => defaultSleep(ms),
    writeState: (o) => writeJson(path.join(state, 'orphan-reap.json'), o),
    readState: () => readJson(path.join(state, 'orphan-reap.json'), null),
    cfg: () => cfgLoad?.() || {},
  };
}

const ancestors = (procs, pid) => {
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const set = new Set();
  for (let p = byPid.get(pid); p && !set.has(p.pid); p = byPid.get(p.ppid)) set.add(p.pid);
  return set;
};
const clip = (s, n = 100) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

function formatAge(ageMs) {
  const totalSec = Math.max(0, Math.floor(ageMs / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) return `${h}h${String(m).padStart(2, '0')}m`;
  if (m > 0) return `${m}m${String(s).padStart(2, '0')}s`;
  return `${s}s`;
}

// Reap selected orphan browser trees: send SIGTERM first, wait a short grace window, then send SIGKILL to any survivors.
// Pure when `kill` and `sleep` (and optional `isAlive`) are injected; when `isAlive` is omitted, liveness uses `kill(pid, 0)`.
export async function reapOrphanBrowsers(targets, {
  dryRun = false,
  graceMs = OR.killGraceMs,
  kill = defaultKill,
  sleep = defaultSleep,
  isAlive = null,
  say = () => {},
  now = () => Date.now(),
} = {}) {
  const at = iso(now());
  const list = Array.isArray(targets) ? targets : [];
  const checkAlive = (pid) => (typeof isAlive === 'function' ? Boolean(isAlive(pid)) : Boolean(kill(pid, 0)));
  const reaped = [];

  if (dryRun) {
    for (const t of list) {
      const pid = t.root?.pid ?? t.pid;
      const pids = t.pids || [pid];
      const rssKb = t.rssKb ?? 0;
      const mb = Math.round(rssKb / 1024);
      const ageMs = t.ageMs ?? t.root?.ageMs ?? (t.ageSec ?? 0) * 1000;
      const command = clip(t.command ?? t.root?.command ?? '', 200);
      const row = { pid, pids, kind: t.kind || 'browser', count: pids.length, rssKb, mb, ageSec: Math.floor(ageMs / 1000), command, dry: true, sigkillFallback: false, termPids: [], killPids: [] };
      say(`${at} orphan-reap: [dry-run] would reap ${row.kind} pid ${row.pid} (${row.count - 1} child(ren), ${row.mb} MB, age ${formatAge(ageMs)}): ${clip(row.command)}`);
      reaped.push(row);
    }
    const totalRssKb = reaped.reduce((a, r) => a + r.rssKb, 0);
    return { at, dryRun: true, action: reaped.length ? 'would_reap' : 'ok', reaped, totalRssKb, totalRssMb: Math.round(totalRssKb / 1024) };
  }

  const staged = [];
  for (const t of list) {
    const pid = t.root?.pid ?? t.pid;
    const pids = t.pids || [pid];
    const termPids = pids.filter((p) => Boolean(kill(p, 'SIGTERM')));
    if (!termPids.length) continue;
    staged.push({ t, pid, pids, termPids });
  }

  if (staged.length > 0 && graceMs > 0) await sleep(graceMs);

  for (const { t, pid, pids, termPids } of staged) {
    const killPids = [];
    for (const p of termPids) {
      if (checkAlive(p) && kill(p, 'SIGKILL')) killPids.push(p);
    }
    const rssKb = t.rssKb ?? 0;
    const mb = Math.round(rssKb / 1024);
    const ageMs = t.ageMs ?? t.root?.ageMs ?? (t.ageSec ?? 0) * 1000;
    const command = clip(t.command ?? t.root?.command ?? '', 200);
    const row = { pid, pids, termPids, killPids, sigkillFallback: killPids.length > 0, kind: t.kind || 'browser', count: pids.length, rssKb, mb, ageSec: Math.floor(ageMs / 1000), command };
    reaped.push(row);
    const via = killPids.length ? `SIGTERM->SIGKILL(${killPids.join(',')})` : 'SIGTERM';
    say(`${at} orphan-reap: reaped ${row.kind} pid ${row.pid} [${pids.join(',')}] via ${via} (${row.mb} MB, age ${formatAge(ageMs)}): ${clip(row.command)}`);
  }

  const totalRssKb = reaped.reduce((a, r) => a + r.rssKb, 0);
  return { at, dryRun: false, action: reaped.length ? 'reaped' : 'ok', reaped, totalRssKb, totalRssMb: Math.round(totalRssKb / 1024) };
}

// One pass. Returns { action, reaped: [{ pid, kind, command, count, mb }] }; a dry run changes nothing.
export async function pass(opts, deps, say = () => {}) {
  const s = settings(deps.cfg());
  const at = iso(deps.now());
  if (!s.enabled) return { at, action: 'disabled', reaped: [] };
  const procs = deps.procs();
  const found = pickOrphans(procs, s, (pid) => deps.cwd(pid), ancestors(procs, deps.self()));
  const reaped = [];
  if (opts.dry_run) {
    for (const f of found) {
      const row = { pid: f.root.pid, kind: f.kind, command: clip(f.root.command, 200), count: f.pids.length, mb: Math.round(f.rssKb / 1024), ageSec: Math.floor(f.root.ageMs / 1000) };
      say(`${at} orphan-reap: would end ${f.kind} pid ${row.pid} and ${row.count - 1} child(ren), ${row.mb} MB, age ${formatAge(f.root.ageMs)}: ${clip(row.command)}`);
      reaped.push({ ...row, dry: true });
    }
    return { at, action: reaped.length ? 'reaped' : 'ok', reaped };
  }

  const staged = [];
  for (const f of found) {
    const termPids = f.pids.filter((pid) => deps.kill(pid, 'SIGTERM'));
    if (!termPids.length) continue;
    staged.push({ f, termPids });
  }

  const canEscalate = typeof deps.isAlive === 'function';
  if (canEscalate && staged.length > 0 && s.killGraceMs > 0) {
    await (deps.sleep ?? defaultSleep)(s.killGraceMs);
  }

  for (const { f, termPids } of staged) {
    const killPids = [];
    if (canEscalate) {
      for (const pid of termPids) {
        if (deps.isAlive(pid) && deps.kill(pid, 'SIGKILL')) killPids.push(pid);
      }
    }
    const row = {
      pid: f.root.pid,
      kind: f.kind,
      command: clip(f.root.command, 200),
      count: f.pids.length,
      mb: Math.round(f.rssKb / 1024),
      ageSec: Math.floor(f.root.ageMs / 1000),
      ...(killPids.length ? { sigkillFallback: true, killPids } : {}),
    };
    reaped.push(row);
    const via = killPids.length ? ` (SIGKILL fallback: ${killPids.join(',')})` : '';
    say(`${at} orphan-reap: ended ${f.kind} pid ${row.pid} and ${row.count - 1} child(ren), ${row.mb} MB, left running ${formatAge(f.root.ageMs)} by a lane that is gone${via}: ${clip(row.command)}`);
  }

  const out = { at, action: reaped.length ? 'reaped' : 'ok', reaped };
  if (reaped.length || deps.readState()?.action === 'reaped') deps.writeState(out);
  return out;
}

// Standalone read-only / dry-run CLI entrypoint: `node src/orphan-reap.mjs [--dry-run] [--min-age-sec 900] [--grace-ms 2500] [--json]`.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const flag = (name) => {
    const i = argv.indexOf(name);
    return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null;
  };
  const dryRun = argv.includes('--dry-run');
  const asJson = argv.includes('--json');
  const minAgeSec = Number(flag('--min-age-sec')) > 0 ? Number(flag('--min-age-sec')) : OR.playwrightMinSec;
  const graceMs = flag('--grace-ms') != null && Number.isFinite(Number(flag('--grace-ms'))) && Number(flag('--grace-ms')) >= 0
    ? Number(flag('--grace-ms'))
    : OR.killGraceMs;
  const procs = listProcesses();
  const targets = selectOrphanBrowsers(procs, { minAgeSec, protectedPids: ancestors(procs, process.pid) });
  const result = await reapOrphanBrowsers(targets, {
    dryRun,
    graceMs,
    say: asJson ? () => {} : (line) => process.stdout.write(`${line}\n`),
  });
  if (asJson) {
    process.stdout.write(`${JSON.stringify({ ...result, scanned: procs.length, minAgeSec, graceMs }, null, 2)}\n`);
  } else if (result.reaped.length === 0) {
    process.stdout.write(`${result.at} orphan-reap: ${dryRun ? '[dry-run] ' : ''}0 orphaned PPID=1 Playwright/automation browser(s) >= ${minAgeSec}s (scanned ${procs.length} user processes)\n`);
  }
}
