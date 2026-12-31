// Deploy: one atomic swap of a tool's live release, so a launchd job never runs half-updated code. A release is a plain
// folder: a tag's (or branch's, or sha's) files with their own node_modules, under ~/Library/Application Support/
// housesitter/releases/<name>/<short sha>. `current` is a symlink to the live one, and every job runs its bin from
// `current`: one rename changes what every job runs, and nothing is pulled into a clone a job might be starting from.
//
// Deploy takes no lock and waits for nobody; it reads the disk and finishes what is left to do. A release is built beside
// its place and renamed into it once it is whole (MARK), so a build that died is never used and never in the way, two
// deploys of one release end with the same folder, and deploying the live release again changes nothing. A release is not a
// git worktree, because a cleanup of idle worktrees took both live ones away on 2026-12-21.

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { judgeAgent, parseAgent } from './agent-health.mjs';
import { TAILNET_UNAVAILABLE_EXIT } from './check-in.mjs';
import { configPath } from './config.mjs';
import { Refusal } from './hands.mjs';
import { WATCH as MEMORY } from './memory.mjs';
import { HANDS } from './mac-jobs.mjs';
import { BUSY_MAC_JOBS, CLEANERS, KEEP_AWAKE } from './recovery.mjs';

export const KEEP = 3;
export const SHA_LEN = 12;

export const TARGETS = {
  housesitter: { repo: 'https://github.com/ourostack/housesitter.git', bin: 'bin/housesitter.mjs', owns: (label) => label.startsWith('bot.ouro.housesitter') },
  shepherd: { repo: 'https://github.com/ourostack/shepherd.git', bin: 'bin/shepherd.mjs', owns: (label) => label === 'bot.ouro.shepherd' },
};

// The job `deploy <name> --install` loads. A deploy never starts one, which would deploy the newest release again; it only has an old one reloaded as Interactive.
export const updaterLabel = (name) => `bot.ouro.housesitter.deploy-${name}`;
const UPDATERS = Object.keys(TARGETS).map(updaterLabel);

export const releasesRoot = (home = os.homedir()) => path.join(home, 'Library', 'Application Support', 'housesitter', 'releases');
export const currentLink = (name, home = os.homedir()) => path.join(releasesRoot(home), name, 'current');
export const defaultClone = (name, home = os.homedir()) => path.join(home, 'code', name);
// Written last into a release that passed its checks.
const MARK = '.housesitter-release.json';
// A Mac with a load in the hundreds needed over 10 minutes for git archive and over 20 for npm install, and lost the update each time. A hung one still ends.
const BUILD_STEP_MS = 4 * 60 * 60_000;
const STALE_BUILD_MS = 24 * 60 * 60_000; // longer than the build steps can take together, so no deploy removes a build still under way
const deployLog = (home) => path.join(home, 'Library', 'Logs', 'housesitter', 'deploys.jsonl');

function deploySettings(home) {
  const file = configPath(process.env, home);
  const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  let cfg;
  try {
    // Unlike loadConfig's empty default, only a genuinely absent file can authorize pruning.
    if (!fs.lstatSync(file, { throwIfNoEntry: false })) return {};
    cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    // A JSON error can quote private config contents.
    return { keepAll: true, unreadable: true, warning: `cannot read ${file} (${e.code || 'invalid JSON'}); keeping all releases. Fix the file and deploy again` };
  }
  if (!object(cfg)) return { keepAll: true, unreadable: true, warning: `${file} must contain a JSON object; keeping all releases. Fix the file and deploy again` };
  const held = cfg.launchd_disabled;
  const keys = object(cfg.deploy) ? Object.keys(cfg.deploy) : null;
  if (cfg.deploy === undefined || keys?.length === 0) return { held };
  // A misspelled name counts as one it can't read: a wrong guess would remove releases for good.
  if (keys?.join() === 'keep_releases' && cfg.deploy.keep_releases === 'all') return { held, keepAll: true };
  return { held, keepAll: true, warning: `cannot read "deploy" in ${file}; keeping all releases. Make it { "keep_releases": "all" }, or remove it to keep three` };
}

// The bin an installer writes into a plist: the live release's when there is one, else the clone's (the path as today).
export function liveBin(fallback, { home = os.homedir(), name = 'housesitter' } = {}) {
  const live = path.join(currentLink(name, home), TARGETS[name].bin);
  return fs.existsSync(live) ? live : fallback;
}

// The command on PATH: ~/.local/bin/<tool>, a two-line script that runs the live release, so a deploy never changes it and
// a fresh shell finds the tool. Deploy writes it every time; a file there that deploy did not write is left alone.
export const SHIM_MARK = '# written by housesitter deploy';
export const shimPath = (name, home = os.homedir()) => path.join(home, '.local', 'bin', name);
export function shimText(name, { home = os.homedir(), node = process.execPath } = {}) {
  const bin = path.join(currentLink(name, home), TARGETS[name].bin);
  return `#!/bin/sh\n${SHIM_MARK}: runs the live ${name} release\nN=${JSON.stringify(node)}; [ -x "$N" ] || N=node\nexec "$N" ${JSON.stringify(bin)} "$@"\n`;
}
function writeShim(name, { home, dry }) {
  const file = shimPath(name, home);
  const text = shimText(name, { home });
  let have = null;
  try { have = fs.readFileSync(file, 'utf8'); } catch { /* none yet */ }
  if (have !== null && !have.includes(SHIM_MARK)) return { ok: true, detail: `${file} is not Housesitter's, so it is left alone` };
  if (have === text) return { ok: true, detail: `${file} is current` };
  if (dry) return { ok: true, detail: `would write ${file}, the command that runs the live ${name}` };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o755 });
  fs.chmodSync(tmp, 0o755);
  fs.renameSync(tmp, file);
  return { ok: true, detail: `${file} ${have === null ? 'written' : 'refreshed'}: ${name} runs the live release from any shell` };
}

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const unesc = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

// The plist's ProgramArguments, unescaped.
export function programArgs(text) {
  const block = text.match(/<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/);
  return block ? [...block[1].matchAll(/<string>([\s\S]*?)<\/string>/g)].map((m) => unesc(m[1])) : [];
}

const nums = (v) => String(v).replace(/^v/, '').split(/[.-]/).map((x) => Number(x) || 0);
export function versionLess(a, b) {
  const x = nums(a), y = nums(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) { const d = (x[i] ?? 0) - (y[i] ?? 0); if (d) return d < 0; }
  return false;
}
const versionOf = (dir) => readJson(path.join(dir, 'package.json'))?.version || null;

// Tags are v-prefixed versions; the newest by its numbers.
export const newestTag = (tags) => tags.filter((t) => /^v\d/.test(t)).sort((a, b) => (versionLess(a, b) ? -1 : versionLess(b, a) ? 1 : 0)).at(-1) ?? null;

const outOfTime = (r, what, ms) => r.error?.code === 'ETIMEDOUT' && `${what} ran out of time: not finished after ${ms / 60_000} minutes. The Mac may be too busy`;

const git = (cwd, args, { timeout = 10 * 60_000, killSignal } = {}) => { // a hung one would stop the hourly job for good
  const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout, killSignal });
  return { ok: r.status === 0, out: String(r.stdout || '').trim(), err: outOfTime(r, `git ${args[0]}`, timeout) || String(r.stderr || r.error?.message || '').trim() };
};

export const defaultLaunchctl = (a) => {
  const r = spawnSync('/bin/launchctl', a, { encoding: 'utf8' });
  return { code: r.status ?? 1, stdout: String(r.stdout || ''), stderr: String(r.stderr || '') };
};

// Two versions were thrown away on a Mac with a load in the hundreds, where 60 seconds wasn't enough to start one. A hung one still ends.
const ANSWER_MS = 10 * 60_000;

// Checks the built release: every .mjs in `files` (the ones git tracks) parses, the bin answers --version with exit 0, and Housesitter's restart-copilot --dry-run plans without a load error.
export function checkRelease(dir, bin, files, answerMs = ANSWER_MS) {
  const ask = (args) => {
    const r = spawnSync(process.execPath, [path.join(dir, bin), ...args], { cwd: dir, encoding: 'utf8', timeout: answerMs });
    const late = r.error?.code === 'ETIMEDOUT' && `${bin} ${args.join(' ')} ran out of time: no answer in ${answerMs / 1000} seconds. The Mac may be too busy, so this doesn't show that the release is broken`;
    return { ...r, late, ended: r.signal ? `was ended by ${r.signal}` : r.error ? `could not start (${r.error.message})` : `exited ${r.status}` };
  };
  const bad = files.filter((f) => spawnSync(process.execPath, ['--check', f], { cwd: dir, encoding: 'utf8' }).status !== 0);
  if (bad.length) return { ok: false, detail: `node --check failed on ${bad.join(', ')}` };
  const v = ask(['--version']);
  if (v.late) return { ok: false, detail: v.late };
  if (v.status !== 0) return { ok: false, detail: `${bin} --version ${v.ended}: ${String(v.stderr || '').trim().slice(0, 200)}` };
  if (path.basename(bin) === 'housesitter.mjs') {
    // The dry run exits 0 even when hackamore fails to load, so the plan text is checked too.
    const d = ask(['restart-copilot', '--dry-run']);
    if (d.late) return { ok: false, detail: d.late };
    const text = `${d.stdout || ''}\n${d.stderr || ''}`;
    const m = text.match(/ERR_[A-Z_]+|Cannot find module/);
    // Exit 1 with "cannot quit:" and no load error means this process can't reach the app's menu (a launchd job such as
    // macd's fleet sync has no UI access), which says nothing about the build.
    const noMenuHere = d.status === 1 && /^\s*\d+\. cannot quit: /m.test(text);
    if ((d.status !== 0 && !noMenuHere) || m) return { ok: false, detail: `restart-copilot --dry-run failed (${m ? m[0] : d.ended}): ${text.trim().slice(0, 200)}` };
  }
  return { ok: true, version: String(v.stdout).trim() };
}

const trackedFiles = (cloneDir, full) => git(cloneDir, ['ls-tree', '-r', '--name-only', '-z', full]).out.split('\0').filter(Boolean);
// Every file is there and it runs: what is on disk decides, not what an earlier deploy said about it.
const isWhole = (dir, bin, files) => files.every((f) => fs.lstatSync(path.join(dir, f), { throwIfNoEntry: false })) && checkRelease(dir, bin, []).ok;

// The files of `full`, their dependencies and the checks, in a folder of its own. npm's cache is deploy's own: ~/.npm can
// hold files only root may write.
function build({ dir, full, files, cloneDir, home, bin, stepMs }) {
  const limit = { timeout: stepMs, killSignal: 'SIGKILL' }; // the wait has no end if a hung one ignores SIGTERM
  const tar = path.join(dir, '.files.tar');
  const a = git(cloneDir, ['archive', '--format=tar', `--output=${tar}`, full], limit);
  if (!a.ok) return { failed: 'build', detail: a.err || 'git archive failed' };
  const x = spawnSync('tar', ['-xf', tar, '-C', dir], { encoding: 'utf8' });
  if (x.status !== 0) return { failed: 'build', detail: String(x.error?.message || x.stderr).trim().slice(0, 300) };
  fs.rmSync(tar);
  // Over SSH, npm may only be on PATH beside the running node.
  const n = spawnSync('npm', ['install', '--omit=dev', '--no-audit', '--no-fund'], { cwd: dir, encoding: 'utf8', ...limit, env: { ...process.env, npm_config_cache: path.join(releasesRoot(home), '.npm-cache'), PATH: `${path.dirname(process.execPath)}:${process.env.PATH}` } });
  if (n.status !== 0) return { failed: 'npm install', detail: outOfTime(n, 'npm install', stepMs) || String(n.error?.message || n.stderr || n.stdout).trim().slice(0, 300) };
  const c = checkRelease(dir, bin, files.filter((f) => f.endsWith('.mjs')));
  if (!c.ok) return { failed: 'check', detail: c.detail };
  fs.writeFileSync(path.join(dir, MARK), `${full}\n`);
  return { version: c.version };
}

// Renames a whole build into its place, and says whether it went in. What another deploy of it put there first is as good, so
// ours goes; a folder that is not whole makes way.
function place(built, dir, good, keepAll, step) {
  for (;;) {
    // A rename alone would silently replace an empty release folder.
    if (!keepAll || !fs.lstatSync(dir, { throwIfNoEntry: false })) {
      try { fs.renameSync(built, dir); return true; } catch (e) { if (!['ENOTEMPTY', 'EEXIST', 'ENOTDIR'].includes(e.code)) throw e; }
    }
    if (fs.existsSync(path.join(dir, MARK)) && good()) return false;
    if (keepAll) {
      // Outside .build-* so neither the finally block nor a later sweep can remove it.
      const aside = fs.mkdtempSync(path.join(path.dirname(dir), 'saved-')), saved = path.join(aside, path.basename(dir));
      // Another deploy may have moved it just now.
      try { fs.renameSync(dir, saved); } catch (e) { fs.rmdirSync(aside); if (e.code !== 'ENOENT') throw e; continue; }
      step('build', true, `moved the old copy aside to ${saved}`);
    } else {
      forget(dir);
      if (fs.lstatSync(dir, { throwIfNoEntry: false })) fs.renameSync(dir, `${built}.old`);
    }
  }
}

// A release from before 0.6.130 is a git worktree that deploy itself locked, so git has to forget it too.
const forget = (dir) => { if (fs.existsSync(path.join(dir, '.git'))) git(dir, ['worktree', 'remove', '--force', '--force', dir]); };

// The release folders on disk, the last one made live first.
const releasesIn = (root) => (fs.existsSync(root) ? fs.readdirSync(root) : []).filter((n) => n.length === SHA_LEN && /^[a-f0-9]+$/.test(n))
  .map((sha) => ({ sha, at: fs.statSync(path.join(root, sha), { throwIfNoEntry: false })?.mtimeMs ?? 0 })).sort((a, b) => b.at - a.at).map((x) => x.sha);

// Builds and links a deploy left when it was stopped part way.
function sweep(root) {
  for (const n of fs.readdirSync(root).filter((x) => /^(\.build-|\.repair-|current\..*\.tmp$)/.test(x))) {
    const f = path.join(root, n);
    const st = fs.lstatSync(f, { throwIfNoEntry: false });
    if (st && Date.now() - st.mtimeMs > STALE_BUILD_MS) fs.rmSync(f, { recursive: true, force: true });
  }
}

// The LaunchAgents this tool owns: the files on disk with its label prefix.
function ownedLabels(agents, name) {
  if (!fs.existsSync(agents)) return [];
  return fs.readdirSync(agents).filter((f) => f.endsWith('.plist')).map((f) => f.slice(0, -'.plist'.length)).filter((l) => TARGETS[name].owns(l) && !UPDATERS.includes(l)).sort();
}

// Decides what one job needs. Any copy of this tool's bin (the clone, an old copy, or the release) in its ProgramArguments is
// pointed at the live release, in place; a script it runs that names such a copy is pointed there too.
function planJob({ label, text, cur, bin, liveBinPath, stopped = false }) {
  const isCopy = (p) => p.endsWith(`/${bin}`) && !p.startsWith(cur + path.sep);
  const pick = (raw) => (isCopy(raw) ? liveBinPath : raw);
  const args = programArgs(text);
  // Before it could be listed as off, this job was caffeinate alone.
  if (label === KEEP_AWAKE.label && args.join(' ') === '/usr/bin/caffeinate -imsu') {
    const next = text.replace(/(<key>ProgramArguments<\/key>\s*<array>)[\s\S]*?(\s*<\/array>)/, (m, open, close) => `${open}${KEEP_AWAKE.program.map((a) => `\n    <string>${esc(a)}</string>`).join('')}${close}`);
    return { label, rewrite: true, next, scripts: [], runsLive: false, keepAlive: true };
  }
  let next = rewriteArgs(text, pick);
  const scripts = [];
  let runsLive = args.some((a) => pick(a).startsWith(cur + path.sep));
  const scriptRe = toolPathRe(bin);
  for (const a of args) {
    if (!a.endsWith('.sh') || !fs.existsSync(a)) continue;
    const body = fs.readFileSync(a, 'utf8');
    // The whole tool path is replaced, quoted or bare, so a path with a space is never half-replaced.
    const out = body.replace(scriptRe, (m) => {
      const p = m.replace(/^["']|["']$/g, '');
      return isCopy(p) || p.startsWith(cur + path.sep) ? `"${liveBinPath}"` : m;
    });
    if (out !== body) scripts.push({ file: a, next: out });
    runsLive ||= out.includes(liveBinPath);
  }
  if (BUSY_MAC_JOBS.includes(label) && runsLive) next = asInteractive(next);
  // Keep-awake names no copy of this tool, but a deploy that took it out and was stopped still has to put it back.
  if (next === text && !scripts.length && !runsLive && !(stopped && label === KEEP_AWAKE.label)) return { label, action: 'left' };
  return { label, rewrite: next !== text, next, scripts, runsLive, keepAlive: /<key>KeepAlive<\/key>\s*<true\/>/.test(text) };
}

// A job's plist as Interactive, unless somebody chose a class for it.
const asInteractive = (text) => (text.includes('<key>ProcessType</key>') ? text : text.replace(/\s*<\/dict>\s*<\/plist>\s*$/, '\n  <key>ProcessType</key><string>Interactive</string>\n</dict>\n</plist>\n'));

// Replaces ProgramArguments elements in place, so the argv keeps its length and order.
export function rewriteArgs(text, pick) {
  return text.replace(/(<key>ProgramArguments<\/key>\s*<array>)([\s\S]*?)(<\/array>)/, (m, open, body, close) => open + body.replace(/<string>([\s\S]*?)<\/string>/g, (s, v) => {
    const raw = unesc(v);
    const next = pick(raw);
    return next === raw ? s : `<string>${esc(next)}</string>`;
  }) + close);
}

// A tool path in a script: double- or single-quoted (it may hold a space, as `Application Support` does), or bare.
const toolPathRe = (bin) => {
  const b = bin.replace(/\./g, '\\.');
  return new RegExp(`"[^"\\n]*/${b}"|'[^'\\n]*/${b}'|[^\\s"'\`;|&()<>]*/${b}(?![^\\s"'\`;|&()<>])`, 'g');
};


export async function deploy({ name, ref = null, clone = null, repo = TARGETS[name]?.repo, why = null, home = os.homedir(), uid = process.getuid(), dry = false, allowDowngrade = false, launchctl = defaultLaunchctl, sleep = sleepSync, runWait = 60000, stepMs = BUILD_STEP_MS, held, afterwards = launchctl === defaultLaunchctl ? startReload : () => {} } = {}) {
  if (!Object.hasOwn(TARGETS, name)) throw new Refusal('input-invalid', `deploy takes housesitter or shepherd, not ${name || 'nothing'}`);
  const t = TARGETS[name];
  const cloneDir = path.resolve(clone || defaultClone(name, home));
  const root = path.join(releasesRoot(home), name);
  const cur = currentLink(name, home);
  const agents = path.join(home, 'Library', 'LaunchAgents');
  const steps = [];
  const step = (s, ok, detail) => steps.push({ step: s, ok, detail });
  const settings = deploySettings(home);
  const { keepAll } = settings;
  if (held === undefined) held = settings.held;
  if (settings.warning) step('config', false, settings.warning);

  if (!clone && !dry && !fs.existsSync(cloneDir)) {
    fs.mkdirSync(path.dirname(cloneDir), { recursive: true });
    const c = git(home, ['clone', '--quiet', repo, cloneDir]);
    if (!c.ok) throw new Refusal('action-failed', `git clone of ${repo} failed: ${c.err}`);
    step('clone', true, `${cloneDir} from ${repo}`);
  }
  if (!git(cloneDir, ['rev-parse', '--git-dir']).ok) throw new Refusal('input-invalid', `no git clone at ${cloneDir}: pass --clone <dir>`);
  const link = linkState(cur);
  if (link.isDir) throw new Refusal('action-failed', `${cur} is a folder, not the link deploy keeps: move it aside first`);
  const previous = link.target;

  // Tags: fetched for a real run; a dry run reads the remote's tags and changes nothing.
  let tags;
  const remoteTags = new Map();
  if (dry) {
    const ls = git(cloneDir, ['ls-remote', '--tags', 'origin']);
    if (!ls.ok) throw new Refusal('action-failed', `git ls-remote failed in ${cloneDir}: ${ls.err}`);
    for (const line of ls.out.split('\n')) {
      const [hash, ref] = line.split('\t');
      // An annotated tag's commit follows the tag itself, with ^{} appended.
      if (ref?.startsWith('refs/tags/')) remoteTags.set(ref.slice('refs/tags/'.length).replace(/\^\{\}$/, ''), hash);
    }
    tags = [...remoteTags.keys()];
    step('fetch', true, 'would fetch origin and its tags');
  } else {
    // Two fetches at once in one clone: git refuses the second, and a moment later it has nothing left to do.
    let f;
    for (let i = 0; i < 6 && !f?.ok; i++) { if (i) sleep(1000); f = git(cloneDir, ['fetch', '--tags', '--force', 'origin']); if (!f.ok && !/lock/i.test(f.err)) break; }
    if (!f.ok) throw new Refusal('action-failed', `git fetch failed in ${cloneDir}: ${f.err}`);
    tags = git(cloneDir, ['tag', '--list', 'v*']).out.split('\n').filter(Boolean);
    step('fetch', true, 'origin and its tags');
  }
  const want = ref || newestTag(tags);
  if (!want) throw new Refusal('input-invalid', `${cloneDir} has no v* tag to deploy: pass --ref <tag|branch|sha>`);
  const resolve = (r) => git(cloneDir, ['rev-parse', '--verify', '--quiet', `origin/${r}^{commit}`]).out || git(cloneDir, ['rev-parse', '--verify', '--quiet', `${r}^{commit}`]).out || null;
  const commitOf = (r) => resolve(remoteTags.get(r) || r);
  const full = commitOf(want);
  if (!full && !dry) throw new Refusal('input-invalid', `no ref ${want} in ${cloneDir}`);
  // A new tag not fetched yet still takes one of the places in the dry run.
  const sha = (full || remoteTags.get(want))?.slice(0, SHA_LEN) || null;
  const dir = sha ? path.join(root, sha) : null;

  const updater = path.join(agents, `${updaterLabel(name)}.plist`);
  const jobs = [];
  const pruned = [];
  const picked = !!full && full !== commitOf(newestTag(tags) || want); // somebody chose something other than the newest release
  const base = { name, ref: want, sha, release: dir, previous, why, dry_run: dry, ...(picked ? { picked } : {}) };
  const fail = (failed, detail, removed) => {
    const out = { ...base, ok: false, failed, detail, removed, steps, jobs, pruned };
    if (!dry && failed !== 'downgrade') appendLog(home, { at: new Date().toISOString(), ...out }); // a refusal did nothing, and the hourly job meets it every hour
    return out;
  };
  // A release older than the live one is a downgrade: it silently reverts shipped fixes (2026-11-25: a fleet sync that misread
  // the version put v0.6.50 over a build with the restart cap). It takes --allow-downgrade, so a caller cannot do it by mistake.
  // The link is read each time: another deploy may have finished meanwhile. A live folder that is gone has its version in the log.
  const olderThanLive = (version) => {
    const at = linkState(cur).target;
    if (dry || allowDowngrade || !at || at === dir || !version) return null;
    const liveV = versionOf(at) || lastLive(home, name);
    return liveV && versionLess(version, liveV) ? `${want} is ${version} and the live release is ${liveV}: not replaced. Pass --allow-downgrade to go back on purpose` : null;
  };
  let version; try { version = JSON.parse(git(cloneDir, ['show', `${full}:package.json`]).out).version; } catch { /* the build says it */ }
  const refused = olderThanLive(version);
  if (refused) return fail('downgrade', refused, false);

  // A note for each loaded job, written before the release it runs can change and removed once that job has run on it. A deploy
  // that was stopped or ended red leaves its notes, so the next one finishes those jobs, and only those.
  const notes = path.join(root, '.jobs'), mine = new Set(), stampText = `${sha} ${process.pid} ${Date.now()}`;
  const noteJob = (l) => { fs.mkdirSync(notes, { recursive: true }); fs.writeFileSync(path.join(notes, l), stampText); mine.add(l); };
  const noteJobs = () => {
    for (const l of ownedLabels(agents, name)) if (isLoaded(launchctl, uid, l)) noteJob(l);
  };

  const files = full ? trackedFiles(cloneDir, full) : [];
  const good = () => isWhole(dir, t.bin, files);
  const whole = Boolean(full) && fs.existsSync(dir) && good();
  let placed = false;
  if (whole && (link.target === dir || fs.existsSync(path.join(dir, MARK)))) {
    step('build', true, link.target === dir ? `${dir} is already live` : `${dry ? 'would use ' : ''}${dir}, built and checked before`);
    base.version = versionOf(dir);
  } else if (dry) {
    step('build', true, `would build ${dir || want}: its files, npm install --omit=dev, then check`);
    if (keepAll && dir && fs.lstatSync(dir, { throwIfNoEntry: false })) step('build', true, `would move the old copy of ${dir} aside`);
  } else {
    fs.mkdirSync(root, { recursive: true });
    sweep(root);
    const tmp = fs.mkdtempSync(path.join(root, '.build-'));
    try {
      const b = build({ dir: tmp, full, files, cloneDir, home, bin: t.bin, stepMs });
      if (b.failed) return fail(b.failed, b.detail, true);
      if (linkState(cur).target === dir) noteJobs();
      placed = place(tmp, dir, good, keepAll, step);
      step('build', true, `${dir}: npm install --omit=dev`);
      step('check', true, `node --check on every tracked .mjs; ${t.bin} --version: ${b.version}`);
      base.version = b.version;
    } finally { for (const f of [tmp, `${tmp}.old`]) fs.rmSync(f, { recursive: true, force: true }); }
  }

  const swap = !dir || linkState(cur).target !== dir;
  const refusedNow = olderThanLive(base.version);
  if (refusedNow) {
    const remove = placed && !keepAll;
    if (remove) fs.rmSync(dir, { recursive: true, force: true });
    return fail('downgrade', refusedNow, remove);
  }

  // Anything but the newest release was picked by hand, and the hourly job would replace it within the hour.
  if (fs.existsSync(updater) && picked) {
    if (!dry) { launchctl(['bootout', `gui/${uid}/${updaterLabel(name)}`]); fs.rmSync(updater, { force: true }); }
    step('updater', true, `${dry ? 'would stop' : 'stopped'} looking for newer releases every hour, so ${want} stays live. To start again: housesitter deploy ${name} --install`);
  }

  // The swap: a temporary link next to `current`, renamed over it. A rename replaces the old link in one step.
  const liveBinPath = path.join(cur, t.bin);
  if (!swap) step('swap', true, `${cur} already points at it`);
  else if (dry) step('swap', true, `would point ${cur} at ${dir ?? 'the new release'}`);
  else {
    fs.utimesSync(dir, new Date(), new Date()); // the order releases were live in, which is the order they are removed in; first, so no other deploy removes it now
    noteJobs();
    if (!fs.existsSync(path.join(dir, t.bin))) return fail('swap', `another deploy removed ${dir} just now: run this again`, true);
    const tmp = `${cur}.${process.pid}.tmp`;
    fs.rmSync(tmp, { force: true });
    fs.symlinkSync(dir, tmp);
    fs.renameSync(tmp, cur);
    step('swap', true, `${cur} -> ${dir}${previous ? ` (was ${previous})` : ''}`);
  }
  const live = !swap && !placed;

  // The release is live by now, so a file this process may not read or write (a sandbox, another owner) is said, and never
  // stops the rest.
  try { const s = writeShim(name, { home, dry }); step('shim', s.ok, s.detail); } catch (e) { step('shim', false, e.message); }

  // The jobs: a plist (or a script it runs) that names a copy of this tool is pointed at the live release; a loaded job is
  // reloaded to take it, and verified loaded afterwards. A KeepAlive job on the release, or one whose script changed, is kicked.
  // Interval jobs run the new code on their next run.
  const offList = launchctl(['print-disabled', `gui/${uid}`]).stdout || '';
  const unloaded = [], failing = [], toRun = [];
  const target = (label) => `gui/${uid}/${label}`;
  for (const label of ownedLabels(agents, name)) {
    if (settings.unreadable && held === undefined) {
      jobs.push({ label, action: 'left', detail: 'cannot check launchd_disabled; fix the config and deploy again' });
      if (!dry && isLoaded(launchctl, uid, label)) failing.push({ label, why: `not moved to this release or checked, ${settings.warning}` });
      continue;
    }
    const file = path.join(agents, `${label}.plist`);
    const note = path.join(notes, label);
    // Going back to a release from before this job: it would only end and be started again, for good. A newer one adds it again.
    if (dir && fs.existsSync(dir) && (label === MEMORY && !readText(path.join(dir, 'src', 'memory.mjs'))?.includes("'--watch'") || label === HANDS && !fs.existsSync(path.join(dir, 'src', 'mac-jobs.mjs')))) {
      if (!dry) { launchctl(['bootout', target(label)]); for (const x of [file, note]) fs.rmSync(x, { force: true }); }
      jobs.push({ label, action: dry ? 'would-remove' : 'removed', detail: `${want} has no such job` });
      continue;
    }
    const loaded = isLoaded(launchctl, uid, label);
    let plan;
    try {
      plan = planJob({ label, text: fs.readFileSync(file, 'utf8'), cur, bin: t.bin, liveBinPath, stopped: !loaded && fs.existsSync(note) });
      if (plan.action === 'left') { jobs.push({ label, action: 'left', detail: 'does not run this tool from a clone, a release or an old copy' }); if (!dry) fs.rmSync(note, { force: true }); continue; }
      if (!dry && loaded && (plan.rewrite || plan.scripts.length)) noteJob(label);
      if (plan.rewrite) writeAtomic(file, plan.next, dry);
      for (const s of plan.scripts) writeAtomic(s.file, s.next, dry);
    } catch (e) {
      jobs.push({ label, action: 'write-failed', detail: `${e.message}${loaded ? '' : '; not loaded, so nothing runs the old path now'}` });
      if (loaded) failing.push({ label, why: `it still runs what it ran before: ${e.message}` });
      continue;
    }
    // The note of one that a stopped deploy took out stays while it is off, so it goes back once it is allowed.
    const cutOut = Boolean(readText(note)?.startsWith(RELOADING));
    if (held?.includes?.(label) || offList.includes(`"${label}" => disabled`)) {
      if (!dry && (loaded || !cutOut)) fs.rmSync(note, { force: true });
      jobs.push({ label, action: 'off', detail: 'switched off on purpose, so it is left alone; the live release runs when it is switched on' });
      continue;
    }
    // An older deploy may have accepted the previous exit while this run was starting and already cleared its note.
    if (!dry && live && loaded && plan.runsLive && !plan.keepAlive && readText(note) === null
      && judgeAgent({ label, a: readAgent(launchctl, uid, label) }).bad_run) noteJob(label);
    // It was switched off when its file got the new class, or loaded by hand from an old copy.
    const old = loaded && !typeLive(launchctl, uid, label, plan);
    if (old && !dry && readText(note) === null) noteJob(label);
    // Noted: it has not run on this release yet. Not loaded as well means a deploy was stopped between taking it out and putting
    // it back.
    if (!dry && loaded && cutOut) fs.writeFileSync(note, readText(note).replace(RELOADING, '')); // it is back, however that came
    const noteText = readText(note);
    // Somebody may have unloaded a cleaner to keep files, so a deploy never loads one again. If a stopped deploy left it out,
    // the Mac's page and doctor say that nothing cleans the disk. One that this very step took out goes back.
    const out = !loaded && CLEANERS.includes(label) && !cutOut;
    if (out && !dry) fs.rmSync(note, { force: true });
    const noted = !out && (noteText !== null || mine.has(label));
    const reload = (loaded && plan.rewrite) || old || (noted && (!loaded || !argsLive(launchctl, uid, label, liveBinPath, plan)));
    const kick = !reload && loaded && (plan.scripts.length > 0 || (plan.keepAlive && plan.runsLive && noted));
    if (noted && !dry) toRun.push({ label, keepAlive: plan.keepAlive, noteText: noteText?.replace(RELOADING, '') });
    if (reload) {
      if (dry) jobs.push({ label, action: 'would-reload', detail: 'its launchd job is rewritten, then it is reloaded' });
      else {
        const plain = (noteText ?? stampText).replace(RELOADING, '');
        fs.mkdirSync(notes, { recursive: true }); fs.writeFileSync(note, RELOADING + plain);
        const r = reloadJob({ label, file, uid, launchctl, sleep });
        if (r.ok) fs.writeFileSync(note, plain);
        if (r.ok) jobs.push({ label, action: 'reloaded', detail: `its launchd job was rewritten, and now runs the live release (${r.attempts} bootstrap ${r.attempts === 1 ? 'try' : 'tries'})` });
        else { unloaded.push({ label, command: `launchctl bootstrap gui/${uid} ${file}` }); jobs.push({ label, action: 'reload-failed', detail: r.error }); }
      }
    } else if (kick) {
      if (dry) jobs.push({ label, action: 'would-kick', detail: 'restarted on the live release' });
      else {
        launchctl(['kickstart', '-k', target(label)]);
        if (isLoaded(launchctl, uid, label)) jobs.push({ label, action: 'kicked', detail: plan.scripts.length ? 'its script now runs the live release' : 'KeepAlive: restarted on the live release' });
        else { unloaded.push({ label, command: `launchctl bootstrap gui/${uid} ${file}` }); jobs.push({ label, action: 'kick-failed', detail: 'not loaded after kickstart' }); }
      }
    } else if (plan.rewrite || plan.scripts.length) {
      jobs.push({ label, action: dry ? 'would-rewrite' : 'rewritten', detail: 'not loaded now: launchd runs the new path when it is loaded' });
    } else {
      jobs.push({ label, action: live && loaded ? 'unchanged' : 'next-run', detail: live && loaded ? 'already runs the live release' : loaded ? 'runs the live release on its next run' : 'not loaded; the live release runs when it is loaded' });
    }
  }

  // This tool's hourly job from before it was Interactive, and one a stopped reload left out. Reloading a job ends its run,
  // which this deploy may be, so a process of its own does it once this one has ended.
  const later = [];
  for (const label of settings.unreadable && held === undefined ? [] : UPDATERS) {
    const file = path.join(agents, `${label}.plist`), note = reloadNote(home, label), text = readText(file);
    if (text === null) { if (!dry) fs.rmSync(note, { force: true }); continue; }
    if ((picked && label === updaterLabel(name)) || (label !== updaterLabel(name) && !fs.existsSync(note))) continue;
    if (held?.includes?.(label) || offList.includes(`"${label}" => disabled`)) continue;
    const next = asInteractive(text), noted = reloading(note) ? null : readText(note), seen = launchctl(['print', `gui/${uid}/${label}`]), loaded = seen.code === 0;
    try { if (next !== text) writeAtomic(file, next, dry); } catch (e) { jobs.push({ label, action: 'left', detail: `could not make it Interactive: ${e.message}` }); continue; }
    if (loaded && !dry) forgetNote(note, noted);
    if (loaded ? typeIn(seen.stdout, next) : !fs.existsSync(note)) continue;
    later.push(label);
    jobs.push({ label, action: dry ? 'would-reload' : 'reload-later', detail: 'it is reloaded as Interactive once no run of it is under way, so a busy Mac gives it time' });
  }
  if (later.length && !dry) afterwards({ home, uid, labels: later });

  // The proof that each loaded job runs this release: start it once, and read how that run ended from launchd's own record.
  // A job that cannot start (MODULE_NOT_FOUND) would otherwise fail in silence until somebody looked.
  for (const { label, keepAlive, noteText } of toRun.filter((x) => !unloaded.some((u) => u.label === x.label))) {
    const a = (keepAlive ? stays : runOnce)({ label, uid, launchctl, sleep, runWait });
    const h = judgeAgent({ label, keepAlive, a });
    const row = jobs.find((x) => x.label === label);
    // Only check-in assigns this exit to a known external failure. Unknown exits and other jobs still fail.
    const external = !keepAlive && label === 'bot.ouro.housesitter.check-in' && h.bad_run && a.exit === TAILNET_UNAVAILABLE_EXIT;
    row.detail += `; ${external ? `ran on this release, but could not read Tailscale (exit ${a.exit}); see ~/Library/Logs and retry housesitter fleet check-in` : h.why}`;
    if (external) row.action = 'ran-with-warning';
    if (h.state === 'failing' && !external) { row.action = 'run-failed'; failing.push({ label, why: h.why }); }
    else if (!external && !a.busy && readText(path.join(notes, label)) === noteText) fs.rmSync(path.join(notes, label), { force: true });
  }

  // The one live until now may still be running a job.
  const first = [...new Set([sha, ...[linkState(cur).target, previous].map((d) => d && path.basename(d))])].filter(Boolean);
  const kept = [...new Set([...first, ...releasesIn(root)])].filter((s) => s === sha || fs.existsSync(path.join(root, s)));
  const older = keepAll ? [] : kept.splice(KEEP);
  for (const old of older) {
    const f = path.join(root, old);
    if (linkState(cur).target === f) continue;
    if (!dry) {
      forget(f);
      try { fs.rmSync(f, { recursive: true, force: true }); } catch (e) { kept.push(old); step('prune', false, `kept ${old}: ${e.message}`); continue; }
    }
    pruned.push({ sha: old, action: dry ? 'would-remove' : 'removed' });
  }
  const count = `${kept.length} release${kept.length === 1 ? '' : 's'}`;
  step('prune', true, keepAll ? `keeping all ${count}; none ${dry ? 'would be ' : ''}removed`
    : `keeping ${count}; ${pruned.length} older ${pruned.length === 1 ? 'folder' : 'folders'} ${dry ? 'would be ' : ''}removed`);

  const out = { ...base, ok: !unloaded.length && !failing.length, ...(unloaded.length ? { failed: 'reload', unloaded } : failing.length ? { failed: 'run', failing } : {}), previous, steps, jobs, pruned, kept, ...(live ? { already_live: true } : {}) };
  // The hourly job mostly finds nothing to do, and a deploy that did nothing is not news.
  if (!dry && !(live && out.ok && picked === pickedByHand(name, home) && jobs.every((j) => ['left', 'off', 'unchanged'].includes(j.action)))) appendLog(home, { at: new Date().toISOString(), ...out });
  return dry ? { ...out, nothing_done: true, message: DRY_MESSAGE } : out;
}

const DRY_MESSAGE = 'deploy: dry run; nothing was done. Without --dry-run this acts for the person, and other people see it.';

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const isLoaded = (launchctl, uid, label) => launchctl(['print', `gui/${uid}/${label}`]).code === 0;

const readAgent = (launchctl, uid, label) => { const r = launchctl(['print', `gui/${uid}/${label}`]); return r.code === 0 ? parseAgent(r.stdout) : { loaded: false }; };

// Written by the process that reloads an updater, with its pid, while the updater may be out: another one leaves it alone
// meanwhile, and if that process was stopped the next deploy of either tool puts the updater back.
const reloadNote = (home, label) => path.join(releasesRoot(home), `.reloading-${label}`);

// Whether another process is reloading it now. A reload takes under a minute, so an older note's pid is somebody else's by now.
function reloading(note, own = process.pid) {
  const pid = Number(readText(note)), at = fs.statSync(note, { throwIfNoEntry: false })?.mtimeMs;
  if (!pid || pid === own || !at || Date.now() - at > 5 * 60_000) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

// Removes the note read before a look that found the updater loaded. One written since is about a newer reload, so it stays.
const forgetNote = (note, read) => { if (read !== null && readText(note) === read) fs.rmSync(note, { force: true }); };

// Its own session, so that neither the end of the job it reloads nor a closed terminal ends it.
const startReload = ({ home, uid, labels }) => spawn(process.execPath, [fileURLToPath(new URL('updater-reload.mjs', import.meta.url)), home, String(uid), String(process.pid), ...labels], { detached: true, stdio: 'ignore' })
  .on('error', (e) => console.error(`Could not start the reload of ${labels.join(' and ')}: ${e.message}. The next deploy tries again.`)).unref();

/** Reloads each updater as Interactive once `parent` has ended and no run of it is under way. What a person did to one meanwhile
 * holds, so everything is read again at each look. One still busy after `wait` ms is left for the next hour's deploy, and one
 * that launchd would not load again is written to the deploy log. */
export function reloadUpdaters({ home, uid, labels, parentAlive = () => false, launchctl = defaultLaunchctl, sleep = sleepSync, wait = 60 * 60_000, pid = process.pid }) {
  let left = labels, slept = 0;
  const nap = (ms) => { slept += ms; sleep(ms); }, errors = new Map();
  while (left.length && slept < wait) {
    if (!parentAlive()) left = left.filter((label) => { errors.delete(label); return !settled({ home, uid, label, launchctl, sleep: nap, pid, failed: (e) => errors.set(label, e) }); });
    if (left.length) nap(errors.size ? 60_000 : 2000);
  }
  for (const [label, error] of errors) appendLog(home, { at: new Date().toISOString(), ok: false, failed: 'reload', unloaded: [{ label, command: `launchctl bootstrap gui/${uid} ${path.join(home, 'Library', 'LaunchAgents', `${label}.plist`)}` }], error });
}

// One look at an updater: true when nothing is left to do for it.
function settled({ home, uid, label, launchctl, sleep, pid, failed }) {
  const file = path.join(home, 'Library', 'LaunchAgents', `${label}.plist`), note = reloadNote(home, label);
  const noted = readText(note);
  if (reloading(note, pid)) return false;
  const { held, unreadable } = deploySettings(home), next = readText(file);
  if (next === null) { fs.rmSync(note, { force: true }); return true; }
  const off = launchctl(['print-disabled', `gui/${uid}`]);
  if (unreadable || held?.includes?.(label) || off.code !== 0 || String(off.stdout).includes(`"${label}" => disabled`)) return true;
  const look = () => { const p = launchctl(['print', `gui/${uid}/${label}`]), a = p.code === 0 ? parseAgent(p.stdout) : { loaded: false }; return { ...a, busy: a.running || a.starting, fine: a.loaded && typeIn(p.stdout, next) }; };
  const a = look();
  if (reloading(note, pid)) return false;
  if (a.loaded) forgetNote(note, noted);
  const cutOut = readText(note) !== null;
  if (a.fine || (!a.loaded && !cutOut)) return true;
  if (a.busy) return false;
  // A stopped reload's note is replaced, never removed first, so there is always one while the updater may be out.
  const mine = `${note}.${pid}`;
  fs.writeFileSync(mine, String(pid));
  try { if (cutOut) fs.renameSync(mine, note); else { fs.linkSync(mine, note); fs.rmSync(mine); } } catch (e) { fs.rmSync(mine, { force: true }); if (e.code === 'EEXIST') return false; throw e; }
  // Since the look, another reload may have finished or taken this one over, or a person may have unloaded it.
  const b = look();
  if (readText(note) !== String(pid)) return false;
  if (b.fine || b.busy || (!b.loaded && !cutOut)) { fs.rmSync(note, { force: true }); return false; }
  const r = reloadJob({ label, file, uid, launchctl, sleep });
  if (!r.ok) { failed(r.error); return false; }
  fs.rmSync(note, { force: true });
  return true;
}

// One run of an interval job on the live release. A run already under way may be the old code, so it is waited out first. One
// that is still busy after runWait is left alone and said so: the regular check judges it when it ends.
function runOnce({ label, uid, launchctl, sleep, runWait }) {
  const until = (done) => { let a = readAgent(launchctl, uid, label); for (let ms = 0; !done(a) && ms < runWait; ms += 500) { sleep(500); a = readAgent(launchctl, uid, label); } return a; };
  const active = (a) => a.running || a.starting;
  const before = until((a) => !active(a));
  if (active(before)) return { ...before, busy: true };
  launchctl(['kickstart', `gui/${uid}/${label}`]);
  const a = until((x) => !x.loaded || (x.runs > before.runs && !active(x)));
  if (active(a)) return { ...a, busy: true };
  return a.loaded && a.runs <= before.runs ? { ...a, runs: 0 } : a;
}

// What launchd was given when it loaded the job, which a plist rewritten since does not change. One that runs a script has no
// tool path to compare, and neither has a record without arguments.
function argsLive(launchctl, uid, label, liveBinPath, plan) {
  const m = String(launchctl(['print', `gui/${uid}/${label}`]).stdout || '').match(/^\targuments = \{([\s\S]*?)^\t\}/m);
  return !m || m[1].includes(liveBinPath) || !programArgs(plan.next).includes(liveBinPath);
}

// Starts the note of a job that is out only while it is reloaded, so that a deploy stopped there has the next one put it back.
const RELOADING = 'reloading ';

// Whether launchd loaded the job as Interactive when its plist says so: a deploy stopped before the reload leaves the old one loaded.
const typeLive = (launchctl, uid, label, plan) => typeIn(launchctl(['print', `gui/${uid}/${label}`]).stdout, plan.next);
function typeIn(printed, plist) {
  if (!/<key>ProcessType<\/key>\s*<string>Interactive</.test(plist)) return true;
  const type = String(printed || '').match(/^\tspawn type = (\w+)/m)?.[1];
  return !type || type === 'interactive';
}

// A job that always runs must still be the same process a few seconds later: one that cannot start is running for a moment too.
// It gets three looks, since launchd takes a moment to start it and another deploy may have just restarted it.
function stays({ label, uid, launchctl, sleep }) {
  let a = readAgent(launchctl, uid, label);
  for (let i = 0; i < 3; i++) {
    sleep(5000);
    const b = readAgent(launchctl, uid, label);
    if (b.running && b.pid === a.pid) return b;
    a = b;
  }
  return { ...a, running: false };
}

// bootout, wait until launchd has let the label go (up to 10 s), then bootstrap; a bootstrap that fails is retried after a
// pause, up to three tries. The job counts as reloaded only when a bootstrap worked and launchctl print finds it: the old one, still
// ending, is found too.
function reloadJob({ label, file, uid, launchctl, sleep }) {
  launchctl(['bootout', `gui/${uid}/${label}`]);
  let error = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    for (let i = 0; i < 20 && isLoaded(launchctl, uid, label); i++) sleep(500);
    const r = launchctl(['bootstrap', `gui/${uid}`, file]);
    if (r.code === 0 && isLoaded(launchctl, uid, label)) return { ok: true, attempts: attempt };
    error = r.stderr.trim() || `launchctl bootstrap exited ${r.code}, and launchctl print does not find it`;
    if (attempt < 3) sleep(2000);
  }
  return { ok: false, error, attempts: 3 };
}

// Writes a file through a temporary, keeping its mode; nothing is written in a dry run.
function writeAtomic(file, text, dry) {
  if (dry) return;
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, text);
    fs.chmodSync(tmp, fs.statSync(file).mode & 0o7777);
    fs.renameSync(tmp, file);
  } finally { fs.rmSync(tmp, { force: true }); }
}

function readText(f) { try { return fs.readFileSync(f, 'utf8'); } catch { return null; } }
function readJson(f) { try { return JSON.parse(readText(f)); } catch { return null; } }

// The version the last deploy that made one live wrote down.
function lastLiveRow(home, name) {
  for (const l of (readText(deployLog(home)) || '').split('\n').reverse()) {
    try { const r = JSON.parse(l); if (r.name === name && r.version && (r.ok || ['reload', 'run'].includes(r.failed))) return r; } catch { /* a cut line */ }
  }
  return null;
}
const lastLive = (home, name) => lastLiveRow(home, name)?.version ?? null;
/** Was the live release chosen with --ref, and not the newest one then? */
export const pickedByHand = (name, home = os.homedir()) => {
  const r = lastLiveRow(home, name);
  return !!(r?.picked || r?.steps?.some((s) => s.step === 'updater')); // rows from before `picked` say only that the hourly job was removed
};

// The live link as it is on disk: a symlink's target (even a broken one), a folder that is not the link, or nothing.
function linkState(cur) {
  let st = null;
  try { st = fs.lstatSync(cur); } catch { /* no link yet */ }
  if (!st) return { target: null, isDir: false };
  if (!st.isSymbolicLink()) return { target: null, isDir: true };
  return { target: fs.readlinkSync(cur), isDir: false };
}

export function brokenReleases(home = os.homedir()) {
  const issues = [];
  for (const name of Object.keys(TARGETS)) {
    const cur = currentLink(name, home);
    const { target } = linkState(cur);
    if (target && !fs.existsSync(cur)) issues.push(`${cur} ✗ points to ${target}, which cannot be reached. From the Housesitter clone: node bin/housesitter.mjs deploy ${name} --why "<who asked and why>"`);
  }
  return issues;
}

function appendLog(home, rec) {
  const f = deployLog(home);
  try {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.appendFileSync(f, `${JSON.stringify(rec)}\n`);
  } catch (e) { rec.steps.push({ step: 'log', ok: false, detail: e.message }); }
}

/** Why a deploy that didn't end well failed, and whether its release is live. */
export const deployFailure = (r) => (r.failing ? `deploy ${r.name}: ${r.ref} is live, but these jobs do not run on it: ${r.failing.map((f) => `${f.label} (${f.why})`).join('; ')}`
  : r.unloaded ? `deploy ${r.name}: ${r.ref} is live, but these jobs are not loaded; load each with: ${r.unloaded.map((u) => u.command).join('; ')}`
  : `deploy ${r.name} did not finish: ${r.detail || 'a step failed'}. The live release is unchanged`);

// What the person reads: the outcome in Housesitter's voice, then each step when it is a dry run.
export function renderDeploy(r) {
  const L = [];
  const warnings = (r.jobs || []).filter((j) => j.action === 'ran-with-warning').map((j) => `  ${j.label}: ${j.action} (${j.detail})`);
  if (r.dry_run) L.push(r.message, `Deploying ${r.name} ${r.ref}${r.sha ? ` (${r.sha})` : ''}, step by step:`);
  if (!r.ok && r.failed === 'reload') {
    L.push(`✗ ${r.name}: the release is live, but ${r.unloaded.length} job${r.unloaded.length === 1 ? ' is' : 's are'} not loaded. Load ${r.unloaded.length === 1 ? 'it' : 'each'} with:`);
    for (const u of r.unloaded) L.push(`  ${u.command}   (${u.label})`);
    L.push(...warnings);
    return L.join('\n');
  }
  if (!r.ok && r.failed === 'run') {
    L.push(`✗ ${r.name}: the release is live, but ${r.failing.length} job${r.failing.length === 1 ? ' does' : 's do'} not run on it:`);
    for (const f of r.failing) L.push(`  ${f.label}: ${f.why}`);
    L.push(...warnings);
    L.push(`Each job's log is in ~/Library/Logs. To go back: housesitter deploy ${r.name} --ref <the older version> --allow-downgrade`);
    return L.join('\n');
  }
  if (!r.ok) {
    L.push(`✗ ${r.name}: ${r.failed} failed (${r.detail}); the live release is unchanged${r.removed ? ', and the new folder is removed' : ''}.`);
    return L.join('\n');
  }
  if (!r.dry_run) L.push(`✓ ${r.name} ${r.version || r.ref} (${r.sha}) is ${r.already_live ? 'already ' : ''}the live release${r.previous && !r.already_live ? `, was ${path.basename(r.previous)}` : ''}.`);
  for (const s of r.steps) L.push(`  ${s.ok ? '·' : '✗'} ${s.step}: ${s.detail}`);
  for (const j of r.jobs) L.push(`  ${j.label}: ${j.action}${j.detail ? ` (${j.detail})` : ''}`);
  if (r.pruned.length) L.push(`  older releases: ${r.pruned.map((p) => `${p.sha} ${p.action}`).join(', ')}`);
  return L.join('\n');
}
