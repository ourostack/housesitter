// `housesitter restart-copilot --plugin-updates`: tell the agent who owns the app when a plugin the app has loaded is older
// than the newest release in the app's plugin cache. It restarts nothing.
//
// The app keeps a skill's text in memory for the life of its process, so a plugin's skills
// stay as they were at the app's start until the app restarts. The app's plugin cache (~/.local/agency/plugins/cache) holds the
// newer release; the running roots (~/.local/agency/plugins/sessions/agency-plugin-<id>.p<pid>/root-N/<plugin>) show
// what each session process loaded. Any restart picks the newer release up; whether to restart for it is the agent's to decide.
// Tell the agent once per restart decision, not once per release. Every pass writes one line to plugin-updates.log.
//
// A launchd agent runs one pass every five minutes (--install-plugin-updates). Everything that touches the Mac goes
// through `deps`, so tests run it against a fake sessions folder and a fake cache.

import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { atomicState } from './calendar-jobs.mjs';
import { appGeneration, family, realDeps, stateDir } from './copilot-app.mjs';
import { Refusal } from './hands.mjs';
import { installAgent, realTell, uninstallAgent } from './recovery.mjs';

export const PLUGIN_LABEL = 'bot.ouro.housesitter.plugin-update-restart';
export const EVERY_SEC = 300;
const LOG_MAX = 1 << 20;

export const pluginHome = (home = os.homedir()) => path.join(home, '.local', 'agency', 'plugins');

// ---------- pure ----------

// 3.2.154 against 3.2.167: numeric parts, a missing part is 0, a pre-release tag sorts before its release.
export function cmpVersion(a, b) {
  const parts = (v) => String(v).trim().replace(/^v/, '').split('+')[0].split('-');
  const nums = (s) => s.split('.').map((x) => parseInt(x, 10) || 0);
  const [pa, pb] = [parts(a), parts(b)];
  const [na, nb] = [nums(pa[0]), nums(pb[0])];
  for (let i = 0; i < Math.max(na.length, nb.length); i++) if ((na[i] || 0) !== (nb[i] || 0)) return (na[i] || 0) < (nb[i] || 0) ? -1 : 1;
  if (pa.length > 1 && pb.length === 1) return -1;
  if (pa.length === 1 && pb.length > 1) return 1;
  return 0;
}

// The plugin's name, version and optional security fix from its manifest, or null.
export function readManifest(dir) {
  for (const f of [path.join(dir, 'plugin.json'), path.join(dir, '.claude-plugin', 'plugin.json')]) {
    try {
      const j = JSON.parse(fs.readFileSync(f, 'utf8'));
      if (j && typeof j.name === 'string' && typeof j.version === 'string') {
        const man = { name: j.name, version: j.version };
        if (j.security_fix === true || (typeof j.security_fix === 'string' && /^[\w.-]+$/.test(j.security_fix))) man.security_fix = j.security_fix;
        return man;
      }
    } catch { /* not here */ }
  }
  return null;
}

// Every plugin loaded by a live session process of the app: [{ name, version, pid, root }]. `owned(pid)` says whether the
// process belongs to the app (a Copilot CLI in a terminal has its own roots, and restarting the app does not refresh them).
export function loadedPlugins(sessionsDir, owned) {
  const out = [];
  let dirs = [];
  try { dirs = fs.readdirSync(sessionsDir); } catch { return out; }
  for (const d of dirs) {
    const m = d.match(/^agency-plugin-.+\.p(\d+)$/);
    if (!m || !owned(Number(m[1]))) continue;
    let roots = [];
    try { roots = fs.readdirSync(path.join(sessionsDir, d)).filter((r) => /^root-\d+$/.test(r)); } catch { continue; }
    for (const r of roots) {
      let plugins = [];
      try { plugins = fs.readdirSync(path.join(sessionsDir, d, r)); } catch { continue; }
      for (const p of plugins) {
        const root = path.join(sessionsDir, d, r, p);
        const man = readManifest(root);
        if (man) out.push({ ...man, pid: Number(m[1]), root });
      }
    }
  }
  return out;
}

// The newest release in the app's plugin cache for each plugin: its Copilot entries that follow a branch or tag (not a pinned
// commit), the most recently fetched one per plugin name. Map name -> { version, sha, spec, fetched_at }.
export function newestReleases(cacheDir) {
  const out = new Map();
  let index;
  try { index = JSON.parse(fs.readFileSync(path.join(cacheDir, 'cache_index.json'), 'utf8')); } catch { return out; }
  for (const e of Object.values(index.entries || {})) {
    if (!/^copilot:/.test(e.spec || '') || /@[0-9a-f]{40}$/.test(e.spec) || !e.dir_name) continue;
    const man = readManifest(path.join(cacheDir, 'entries', e.dir_name));
    if (!man) continue;
    const had = out.get(man.name);
    if (!had || e.fetched_at > had.fetched_at) out.set(man.name, { version: man.version, security_fix: man.security_fix, sha: e.resolved_sha || null, spec: e.spec, fetched_at: e.fetched_at, dir: path.join(cacheDir, 'entries', e.dir_name) });
  }
  return out;
}

// ---------- what a restart would change ----------
//
// A restart only helps with what a process fixes at its start: its skills (text and descriptions), hooks, agents and
// manifests, and the MCP tool list. Desk's own runtime updates in place (a release changes `mcp/src` under a running
// server), so a release that touches only that is no reason to restart; what counts is the MCP session layer, the tool
// names, descriptions and schemas the host registered when the session began. Every other plugin
// counts on any skill, hook or agent change. A manifest is compared without its version, so a bare version bump is nothing.

export const FIXED = ['skills/', 'agents/', 'hooks/', 'plugin.json', '.claude-plugin/plugin.json', '.mcp.json', '.mcp.copilot.json', '.mcp.claude-codex.json', 'agency.json', 'settings.json'];
export const DESK_SESSION_LAYER = ['mcp/src/tool-names.js', 'mcp/src/tool-schemas.js', 'mcp/src/tool-schema-parts.js', 'mcp/web-catalog.json'];

export const fixedPaths = (name) => (name === 'desk' ? [...FIXED, ...DESK_SESSION_LAYER] : FIXED);
const inSpec = (rel, paths) => paths.some((p) => (p.endsWith('/') ? rel.startsWith(p) : rel === p));

function walk(root, dir = '', out = new Map()) {
  let entries = [];
  try { entries = fs.readdirSync(path.join(root, dir), { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const rel = dir ? `${dir}/${e.name}` : e.name;
    if (e.isDirectory() && !['node_modules', '.git'].includes(e.name)) walk(root, rel, out);
    else if (e.isFile()) out.set(rel, path.join(root, rel));
  }
  return out;
}

function contentOf(file, rel, live) {
  try {
    const buf = fs.readFileSync(file);
    if (live?.skills && rel.startsWith('skills/')) {
      const header = buf.toString('utf8').match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
      return Buffer.from(header?.[1] ?? '');
    }
    if (!rel.endsWith('plugin.json')) return buf;
    const { version, security_fix, ...rest } = JSON.parse(buf.toString('utf8'));
    return Buffer.from(JSON.stringify(rest));
  } catch { return null; }
}

// The fixed-per-process files that differ between a loaded copy and the newer release (added, removed or changed).
export function changedFixed(loadedRoot, newRoot, name, fingerprints, live) {
  const paths = fixedPaths(name);
  const a = walk(loadedRoot), b = walk(newRoot);
  const out = [];
  for (const rel of [...new Set([...a.keys(), ...b.keys()])].sort()) {
    if (!inSpec(rel, paths)) continue;
    // Desk can report a pending registration while the scripts and skill bodies already follow the release.
    if (live?.hooks && rel.startsWith('hooks/') && !rel.endsWith('.json')) continue;
    if (live?.skills && rel.startsWith('skills/') && !rel.endsWith('/SKILL.md')) continue;
    const x = a.has(rel) ? contentOf(a.get(rel), rel, live) : null, y = b.has(rel) ? contentOf(b.get(rel), rel, live) : null;
    if (x && y && x.equals(y)) continue;
    out.push(rel);
    fingerprints?.set(rel, y ? createHash('sha256').update(y).digest('hex') : null);
  }
  return out;
}

// Desk (3.2.198+) knows better than this list: a live Desk follows skill text and hook scripts from the newest release on its
// own, so only the skill list and descriptions, and the hook registration, are fixed per process. Its
// changesPerProcess(loadedDir, newDir, name, live) answers that, and the newest fetched Desk carries it. `live` is read from a
// loaded Desk copy the way Desk's own boot reads it; the oldest loaded copy is the one a restart would replace.
export function deskLive(loaded) {
  const desks = loaded.filter((l) => l.name === 'desk').sort((a, b) => cmpVersion(a.version, b.version));
  if (!desks.length) return { skills: false, hooks: false };
  const root = desks[0].root;
  const follows = fs.existsSync(path.join(root, 'hooks', 'lib', 'current-release.cjs'));
  return { skills: follows && fs.existsSync(path.join(root, 'hooks', 'copilot-skill-current.cjs')), hooks: follows };
}

// The `changes` for findUpdates: Desk's rule (from the newest fetched Desk release) when it exports one, else changedFixed.
// A rule that throws or answers something other than a boolean falls back to changedFixed for that comparison.
export async function changesFor(newest, loaded) {
  const rel = newest.get('desk');
  if (!rel) return changedFixed;
  let rule;
  try {
    rule = (await import(pathToFileURL(path.join(rel.dir, 'mcp', 'src', 'runtime', 'plugin-update.js')).href)).changesPerProcess;
  } catch { return changedFixed; }
  if (typeof rule !== 'function') return changedFixed;
  const live = deskLive(loaded);
  return (loadedRoot, newRoot, name, fingerprints) => {
    const diff = (liveFiles) => changedFixed(loadedRoot, newRoot, name, fingerprints, liveFiles);
    let fixed;
    try { fixed = rule(loadedRoot, newRoot, name, live); } catch { return diff(); }
    if (typeof fixed !== 'boolean') return diff();
    if (!fixed) return [];
    const files = diff(name === 'desk' ? live : undefined);
    return files.length ? files : [`${name}: a change Desk counts as fixed at a process's start`];
  };
}

// What is stale: for each plugin the newest release has a higher version than some loaded copy (every loaded plugin, or only
// those in `watched`) AND changes something fixed per process. { updates, runtime_only }: updates are
// [{ name, from (the oldest loaded), to, sha, sessions (processes on an older one), loaded: [versions], changed: [paths] }];
// runtime_only are the releases that are newer but change nothing a restart would pick up.
export function findUpdates(loaded, newest, { watched = null, changes = changedFixed, snapshots } = {}) {
  const updates = [], runtime_only = [];
  const seen = new Map();
  for (const name of [...new Set(loaded.map((l) => l.name))].sort()) {
    if (watched && !watched.includes(name)) continue;
    const rel = newest.get(name);
    const mine = loaded.filter((l) => l.name === name);
    if (!rel || !mine.length) continue;
    const older = mine.filter((l) => cmpVersion(l.version, rel.version) < 0);
    if (!older.length) continue;
    const from = older.map((l) => l.version).sort(cmpVersion)[0];
    const changed = new Set();
    const fingerprints = snapshots && new Map();
    // One comparison per version a process loaded: the same version is the same files.
    for (const o of older) {
      const key = `${name}|${o.version}|${rel.version}`;
      if (!seen.has(key)) seen.set(key, changes(o.root, rel.dir, name, fingerprints));
      for (const f of seen.get(key)) changed.add(f);
    }
    const u = { name, from, to: rel.version, sha: rel.sha, sessions: new Set(older.map((l) => l.pid)).size, loaded: [...new Set(mine.map((l) => l.version))].sort(cmpVersion), changed: [...changed].sort() };
    // Keep the exact content compared, not just the paths: a hook can change twice under the same name.
    if (snapshots && changed.size) snapshots.set(name, { to: u.to, security_fix: rel.security_fix, files: Object.fromEntries(u.changed.map((f) => [f, fingerprints.get(f) ?? null])) });
    (changed.size ? updates : runtime_only).push(u);
  }
  return { updates, runtime_only };
}

export const reasonFor = (updates) => `a plugin update (${updates.map((u) => `${u.name} ${u.from} → ${u.to}`).join(', ')})`;

function previous(told, u) {
  // The agent may have deferred a later release than the one in the notice. Older state held just a version.
  const saved = Object.hasOwn(told, u.name) && told[u.name];
  const last = typeof saved === 'string' ? { to: saved } : saved;
  return last && [last.through, last.to].some((v) => v && cmpVersion(u.from, v) < 0) ? last : null;
}

const material = (f) => /^hooks\/|(?:^|[./_-])(?:security|cve-\d+|ghsa)(?:[./_-]|$)/i.test(f);
const exceptions = 'a hook change or security fix can notify you sooner';
const deferCommand = 'housesitter restart-copilot --plugin-updates --defer-until';

function detail(u, last, current, now) {
  const { files, security_fix: fix } = current ?? { files: Object.fromEntries((u.changed ?? []).map((f) => [f, null])) };
  const security = fix && fix !== last?.security_fix ? `security fix${fix === true ? '' : `: ${fix}`}` : '';
  const due = last?.until && now >= Date.parse(last.until);
  if (!last?.files) {
    const items = [security, ...Object.keys(files)].filter(Boolean).join(', ');
    if (!last?.to) return `Changed: ${u.name}: ${items}`;
    if (!due && (cmpVersion(u.to, last.to) <= 0 || (!security && !Object.keys(files).some(material)))) return null;
    return `${due ? 'Reminder. ' : ''}The ${u.name} ${last.to} notice did not record paths. Now pending: ${items}`;
  }
  const changed = Object.keys(files).filter((f) => files[f] !== last.files[f]);
  const gone = Object.keys(last.files).filter((f) => !Object.hasOwn(files, f));
  if (!due && !security && !changed.some(material) && !gone.some(material)) return null;
  const delta = [security, changed.join(', '), gone.length && `no longer pending: ${gone.join(', ')}`].filter(Boolean).join('; ');
  return `${due ? 'Reminder. ' : ''}Since the last notice for ${u.name}: ${delta || 'nothing new'}`;
}

export function decide({ appRunning, updates, runtimeOnly = [], told = {}, snapshots = new Map(), now, deferUntil, dryRun, sending = [] }) {
  if (!appRunning) return { action: 'none', code: 'app-not-running', why: 'the Copilot app is not running' };
  if (!updates.length && runtimeOnly.length) return { action: 'none', code: 'runtime-only', why: `${reasonFor(runtimeOnly)}: the newer release changes nothing a process fixes at its start (no skill, hook, agent or MCP session file), so a restart would add nothing` };
  if (!updates.length) return { action: 'none', code: 'current', why: 'every loaded plugin is at the newest release in the plugin cache' };
  if (deferUntil) {
    const waiting = updates.filter((u) => previous(told, u) || sending.includes(u.name));
    if (!waiting.length) return { action: 'none', code: 'not-notified', why: 'no pending notice to defer; check with housesitter restart-copilot --plugin-updates --dry-run' };
    return { action: 'defer', code: 'deferred', until: deferUntil, plugins: waiting.map((u) => u.name), why: `${dryRun ? 'would defer' : 'deferred'} reminders for ${reasonFor(waiting)} until ${deferUntil}; ${exceptions}` };
  }
  const notices = [];
  const deferred = [];
  for (const u of updates) {
    const last = previous(told, u);
    const text = detail(u, last, snapshots.get(u.name), now);
    if (text) notices.push({ name: u.name, from: u.from, to: u.to, text });
    else if (last?.until) deferred.push(`${u.name} until ${last.until}`);
  }
  if (notices.length) return { action: 'tell', code: 'update', why: `${reasonFor(notices)} is waiting for the app's next restart`, notices };
  if (deferred.length) return { action: 'none', code: 'deferred', why: `reminders deferred for ${deferred.join(', ')}; ${exceptions}` };
  return { action: 'none', code: 'told', why: `${reasonFor(updates)} is waiting for the app's next restart; the agent was told` };
}

function deadline(value, now) {
  const ms = Date.parse(value);
  const date = value.slice(0, 10);
  if (!/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):\d\d(?::\d\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d)$/.test(value)
      || !(ms > now) || new Date(date).toISOString().slice(0, 10) !== date) {
    throw new Refusal('input-invalid', `Nothing was deferred. Use ${deferCommand} with a future ISO time including Z or a UTC offset.`);
  }
  return new Date(ms).toISOString();
}

// ---------- the Mac ----------

export function realPluginDeps({ home = os.homedir(), copilotHome, state = stateDir(home) } = {}) {
  const file = path.join(state, 'plugin-updates.json');
  const logFile = path.join(state, 'plugin-updates.log');
  const sending = path.join(state, 'plugin-updates.sending');
  const deps = realDeps({ copilotHome, home, state });
  const readClaim = (claim) => {
    let data;
    try { data = fs.readFileSync(claim, 'utf8'); }
    catch (e) { if (e.code === 'ENOENT') return null; throw e; }
    return JSON.parse(data);
  };
  return {
    ...deps,
    sessionsDir: path.join(pluginHome(home), 'sessions'),
    cacheDir: path.join(pluginHome(home), 'cache'),
    tell: realTell({ state, home, notice: null }),
    sending: () => {
      const owner = readClaim(sending);
      return owner && deps.alive(owner.pid) ? owner.names : [];
    },
    claim: (names) => {
      const claim = names ? sending : path.join(state, 'plugin-updates.saving');
      fs.mkdirSync(state, { recursive: true });
      // Publish the complete claim exclusively so a simultaneous answer never reads a partial file.
      const tmp = `${claim}.${randomUUID()}`;
      fs.writeFileSync(tmp, JSON.stringify({ pid: process.pid, names }), { flag: 'wx', mode: 0o600 });
      try { fs.linkSync(tmp, claim); }
      catch (e) {
        if (e.code !== 'EEXIST') throw e;
        const owner = readClaim(claim);
        if (owner && !deps.alive(owner.pid)) fs.unlinkSync(claim);
        return null;
      } finally { fs.unlinkSync(tmp); }
      return () => fs.unlinkSync(claim);
    },
    readState: () => {
      try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
      catch (e) { if (e.code === 'ENOENT') return {}; throw e; }
    },
    writeState: (o) => { fs.mkdirSync(state, { recursive: true }); atomicState(file, o); },
    log: (line) => {
      fs.mkdirSync(state, { recursive: true });
      try { if (fs.statSync(logFile).size > LOG_MAX) fs.renameSync(logFile, `${logFile}.1`); } catch { /* no log yet */ }
      fs.appendFileSync(logFile, `${line}\n`);
    },
    logFile,
  };
}

// One pass. A deferral is an answer to the watcher, never another turn for the agent.
export async function pass(opts, deps, say = () => {}) {
  const now = deps.now();
  const deferUntil = opts.defer_until == null ? null : deadline(opts.defer_until, now);
  const stamp = new Date(now).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const out = (line) => { const l = `${stamp} plugin-updates${opts.dry_run ? ' (dry run)' : ''}: ${line}`; say(l); if (!opts.dry_run) { try { deps.log?.(l); } catch { /* the log is a courtesy */ } } };
  const g = await appGeneration(opts, deps).catch(() => ({ main: null }));
  const procs = g.main ? await deps.ps() : [];
  const mine = new Set(g.main ? family(procs, g.main.pid, g.dir) : []);
  const loaded = g.main ? loadedPlugins(deps.sessionsDir, (pid) => mine.has(pid)) : [];
  const newest = newestReleases(deps.cacheDir);
  const changes = deps.changes ?? await changesFor(newest, loaded);
  const snapshots = new Map();
  const { updates, runtime_only: runtimeOnly } = findUpdates(loaded, newest, { watched: opts.watched, changes, snapshots });
  const told = deps.readState?.().told || {};
  const sending = deferUntil ? deps.sending?.() ?? [] : [];
  const d = decide({ appRunning: Boolean(g.main), updates, snapshots, runtimeOnly, told, now, deferUntil, sending, dryRun: opts.dry_run });
  // Which version of each plugin the app's processes run now, for callers that need a floor (the laptop's arrival check).
  const loadedVersions = [...new Map(loaded.map((l) => [`${l.name}@${l.version}`, { name: l.name, version: l.version }])).values()];
  const res = { decision: d, updates, runtime_only: runtimeOnly, loaded: loadedVersions, loaded_processes: new Set(loaded.map((l) => l.pid)).size, told: false };
  if (opts.dry_run) { out(`${d.action === 'tell' ? 'would tell the agent: ' : ''}${d.why}`); return res; }
  if (d.action !== 'tell') {
    if (d.action === 'defer' || updates.some((u) => !previous(told, u)?.files) || runtimeOnly.some((u) => Object.hasOwn(told, u.name))) {
      await remember(deps, res, snapshots, now);
    }
    out(d.why);
    return res;
  }
  // Manual checks can overlap launchd. The answer must still get through while the sender waits.
  const release = deps.claim?.(d.notices.map((n) => n.name));
  try {
    if (release === null || (release && JSON.stringify(deps.readState().told ?? {}) !== JSON.stringify(told))) {
      res.decision = { action: 'none', code: 'busy', why: 'another check is handling the plugin notice' };
      out(res.decision.why);
      return res;
    }
    const text = `${d.why}. ${d.notices.map((n) => n.text).join('. ')}. Nothing was restarted. For one reminder, run only: ${deferCommand} YYYY-MM-DDThh:mm:ssZ (UTC); ${exceptions}. Otherwise take no action. Reply in one line.`;
    const r = await deps.tell(text);
    if (!r.ok) { out(`could not tell the agent: ${r.error}`); return res; }
    res.told = true;
    await remember(deps, res, snapshots, now);
    out(`told the agent: ${d.why}`);
    return res;
  } finally { release?.(); }
}

// Hold the state lock only for the read/merge/write, never for the agent's turn.
async function remember(deps, res, snapshots, now) {
  let release = deps.claim?.();
  for (let i = 0; release === null && i < 40; i++) {
    await wait(25);
    release = deps.claim();
  }
  if (release === null) throw new Refusal('action-failed', 'Could not save the plugin notice while another check was writing. Retry housesitter restart-copilot --plugin-updates.');
  try {
    const told = deps.readState?.().told ?? {};
    const next = afterPass(res, snapshots, told, now);
    if (JSON.stringify(next) !== JSON.stringify(told)) deps.writeState({ told: next });
  } finally { release?.(); }
}

function afterPass({ decision: d, updates, runtime_only: runtimeOnly }, snapshots, told, now) {
  const next = Object.assign(Object.create(null), told);
  for (const u of runtimeOnly) delete next[u.name];
  for (const u of updates) {
    const last = previous(told, u);
    const current = snapshots.get(u.name);
    if (d.plugins?.includes(u.name)) {
      const baseline = !last?.files && last?.to === u.to ? current : last;
      next[u.name] = { ...baseline, through: u.to, until: d.until };
    } else if (d.notices?.some((n) => n.name === u.name)) {
      const reminder = Date.parse(last?.until) > now ? { until: last.until, through: last.through } : {};
      next[u.name] = { ...current, ...reminder };
    } else if (last?.to && !last.files) next[u.name] = { ...last, ...current };
  }
  return next;
}

// ---------- the launchd agent ----------

// Write (and, unless dry, load) the agent that runs one pass every five minutes. Desk looks for its file to say an update
// "will be picked up automatically".
export const installPluginAgent = ({ node, bin, ...rest }) => installAgent({ label: PLUGIN_LABEL, program: [node, bin, 'restart-copilot', '--plugin-updates', '--quiet'], every: EVERY_SEC, logName: 'housesitter-plugin-updates.launchd.log', ...rest });

export const uninstallPluginAgent = (o) => uninstallAgent({ label: PLUGIN_LABEL, ...o });

export function renderPass(r) {
  const L = [`${r.decision.code}: ${r.decision.why}`];
  L.push(`loaded by ${r.loaded_processes} session process(es) of the app`);
  for (const n of r.decision.notices || []) L.push(`  ${n.text}`);
  for (const u of r.updates) L.push(`  ${u.name}: ${u.from} → ${u.to}${u.sha ? ` (${u.sha.slice(0, 8)})` : ''}; ${u.sessions} process(es) behind; loaded: ${u.loaded.join(', ')}; fixed per process and changed: ${u.changed.join(', ')}`);
  for (const u of r.runtime_only || []) L.push(`  ${u.name}: ${u.from} → ${u.to} is newer but runtime-only: nothing a restart would pick up`);
  if (!r.updates.length && !(r.runtime_only || []).length) L.push('  no plugin is behind');
  return L.join('\n');
}
