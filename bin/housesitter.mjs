#!/usr/bin/env node
// housesitter: keep an always-on Mac that hosts your agents alive and drivable, hands-off, through a cheap IP-KVM.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { configPath, loadConfig, macConfig, macName, secretStore, saveConfig, updateMac } from '../src/config.mjs';
import { adopt, defaultRefs, fakeDeps, hostIfconfig, pushPeerTrust, realDeps } from '../src/adopt.mjs';
import { night, render } from '../src/demo.mjs';
import { accessLine, adminFacts, buildDoctor, kvmAlertItems, renderDoctor, signingBlocked, signingFacts, signingItem } from '../src/doctor.mjs';
import { alertFacts, destination, localChecks, silentKvmsPath, startupFacts, targetKvm } from '../src/kvm-alerts.mjs';
import { pluginItem, readKvmPlugin } from '../src/kvm-plugin.mjs';
import { readKvmReports, reportsBlocked, reportsItem } from '../src/kvm-reports.mjs';
import { renderEvening, replay } from '../src/evening.mjs';
import { glimpse as paintGlimpse, painter, beside } from '../src/paint.mjs';
import { Refusal, driver, observeScreen, open, outboxTransport, passivePicture } from '../src/hands.mjs';
import { frameSource } from '../src/frames.mjs';
import { connect, summarise } from '../src/kvmd.mjs';
import * as Peer from '../src/peer.mjs';
import * as PeerSign from '../src/peer-sign.mjs';
import * as Plugins from '../src/plugin-updates.mjs';
import { peerWatch, which } from '../src/peer-watch.mjs';
import * as Plug from '../src/plug.mjs';
import * as KvmPlug from '../src/kvm-plug.mjs';
import { recordProof } from '../src/proof.mjs';
import * as Watch from '../src/watch.mjs';
import * as O from '../src/outbox.mjs';
import os from 'node:os';
import { describeStatus, knownHostsPath, kvmHost, pinnedSsh, readSitterStatus, sitterClient, sshKeyPath, sshRunner } from '../src/sitter.mjs';
import * as Copilot from '../src/copilot-app.mjs';
import * as Beat from '../src/heartbeat.mjs';
import * as Disk from '../src/disk-prune.mjs';
import { agentKnows, warnOfDisk } from '../src/disk-warning.mjs';
import * as Memory from '../src/memory.mjs';
import * as Reap from '../src/orphan-reap.mjs';
import * as Reins from '../src/reins-restart.mjs';
import * as RestartGuards from '../src/restart-guards.mjs';
import * as OsUp from '../src/os-update.mjs';
import * as Agents from '../src/agent-health.mjs';
import * as AfterBoot from '../src/after-boot.mjs';
import * as Prompts from '../src/prompts.mjs';
import { startPromptJob } from '../src/prompt-job.mjs';
import { lastPicture, saveShot, sweepShots } from '../src/shots.mjs';
import * as CalendarJobs from '../src/calendar-jobs.mjs';
import * as Rec from '../src/recovery.mjs';
import * as Fleet from '../src/fleet.mjs';
import * as FleetRun from '../src/fleet-run.mjs';
import * as CheckIn from '../src/check-in.mjs';
import * as MacJobs from '../src/mac-jobs.mjs';
import { keepAsked, shareAsked } from '../src/asked.mjs';
import { doctorShepherd, installShepherd, shepherdInstalled, shepherdJob, shepherdProblems } from '../src/shepherd-job.mjs';
import { diskCleaner, doctorCleaner, dropCleaner, keepCleaner, sweepByHand } from '../src/disk-cleaner.mjs';
import { PLIST as MARKS_JOB, setMarksJob } from '../src/memory-marks.mjs';
import { PLIST as SPOTLIGHT_JOB, setSpotlightJob, spotlightProblem } from '../src/spotlight.mjs';
import { PLIST as PUSH_LINE_JOB, keptByHand, pushLineCommand, pushLineFinding, setPushLineJob, workMac, workMacKept } from '../src/push-line.mjs';
import * as Apple from '../src/apple-account.mjs';
import * as Steer from '../src/steer.mjs';
import * as Hold from '../src/hold.mjs';
import * as Arrival from '../src/laptop-arrival.mjs';
import * as Deploy from '../src/deploy.mjs';
import * as KvmUpdate from '../src/kvm-update.mjs';
import { strand } from '../src/strand.mjs';
import * as Secrets from '../src/secrets.mjs';
import * as Controller from '../src/controller.mjs';
import * as KvmVault from '../src/kvm-vault.mjs';
import * as Access from '../src/kvm-access.mjs';
import * as ScreenClear from '../src/screen-clear.mjs';
import * as SetUp from '../src/set-up.mjs';

// This Mac's name in the config, where the config has a KVM for it.
const ownKvm = (cfg) => { const own = macName(os.hostname(), cfg); return cfg.macs?.[own]?.kvm?.endpoints?.length ? own : null; };

// Node won't strip types under node_modules. A clone or deployed release needs neither loader API.
async function npmKitHook() {
  if (!import.meta.url.includes('/node_modules/')) return;
  const { registerHooks, stripTypeScriptTypes } = await import('node:module');
  if (!registerHooks || !stripTypeScriptTypes) {
    console.error(`housesitter: Node ${process.versions.node} can't load this npm install. Use Node 22.18 or later in 22.x, or Node 23.5 or later, then run housesitter --version.`);
    process.exit(1);
  }
  const kit = new URL('../lib/ouro-ui/registry/ouro/ax/', import.meta.url).href;
  return registerHooks({
    load(url, context, nextLoad) {
      if (!url.startsWith(kit) || !url.endsWith('.ts')) return nextLoad(url, context);
      const text = fs.readFileSync(new URL(url), 'utf8');
      // Only the synchronous stripper's own notice, never other warnings or diagnostics from running the kit.
      const emit = process.emitWarning;
      process.emitWarning = function (...args) {
        if (args[1] === 'ExperimentalWarning' && args[0] === 'stripTypeScriptTypes is an experimental feature and might change at any time') return;
        return emit.apply(this, args);
      };
      try {
        return { format: 'module', source: stripTypeScriptTypes(text), shortCircuit: true };
      } finally {
        process.emitWarning = emit;
      }
    },
  });
}

const hook = await npmKitHook();
const { isCommand, parseCall, previewOf, refusalOf, runHelp, needsWhy } = await import('../src/cli-table.mjs');
const { quietPipes } = await import('#ouro-ax/cli.ts');
hook?.deregister();

quietPipes(process);
const kitIo = { stdout: process.stdout, stderr: process.stderr };

const sitterSsh = (mac) => sshRunner(mac.name, kvmHost(mac));
const sitterOps = (mac) => ({ op: (...args) => sitterClient(mac).op(...args) });
const sitterDir = (mac) => mac.kvm?.sitter_home || '/etc/kvmd/user/housesitter';
const onSitter = (mac, args) => `${mac.kvm?.sitter_home ? `HOUSESITTER_HOME='${mac.kvm.sitter_home}' ` : ''}python3 ${sitterDir(mac)}/sitter.py ${args}`;

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

// ls and do check actions against hackamore's schema, the one dependency. Loaded only for them, so every other command
// runs from a clone that has not run `npm install`.
async function reinsLayer() {
  try { return await import('../src/reins.mjs'); } catch (e) {
    if (e.code !== 'ERR_MODULE_NOT_FOUND' || !/@ouro\.bot\/hackamore/.test(e.message)) throw e;
    throw new Refusal('action-failed', `ls and do need @ouro.bot/hackamore, which is not installed here. Run \`npm install\` in ${ROOT}, or run housesitter with \`npx github:ourostack/housesitter\`. Every other command works without it.`);
  }
}

// The kit parses every call (src/cli-table.mjs): `opt` is its flags, and `cmd`, `name` and `rest` are the command's words
// and then its arguments, in the order the table declares them.
const argv = process.argv.slice(2);
let opt = {};
let json = false;
let cmd, name, rest;
const say = (t) => { if (!json) console.log(t); };
let emitted = false;
const emit = (o) => { emitted = true; console.log(JSON.stringify(o)); };

async function hands(mac) {
  return open(mac.name, { deps: { mac, sitter: sitterOps(mac), last: lastPicture(mac.name) } });
}

// Once a picture is saved, a later command's click is read in it. A picture nobody got never counts.
function remember(mac, h) {
  try { lastPicture(mac.name).write(h.picture); } catch (e) { console.error(`housesitter: could not remember this picture's size, so don't click in it from another command: ${e.message}`); }
}

async function kvmLook(mac) {
  const store = secretStore();
  const { client, endpoint } = await connect({ endpoints: mac.kvm.endpoints, pin: mac.kvm.tls_sha256, user: mac.kvm.user, password: () => store.get(mac.kvm.admin_password) || '' });
  const [info, hid, streamer] = await Promise.all([client.info(), client.hid().catch(() => null), client.streamer().catch(() => null)]);
  return { ...summarise({ info, hid, streamer }), via: `${endpoint.label || endpoint.url}${endpoint.fallback ? ' (fallback)' : ''}` };
}

function useColor() { return !opt.plain && !process.env.NO_COLOR && (Boolean(process.stdout.isTTY) || process.env.FORCE_COLOR === '1'); }

function showLook(l) {
  if (json) { emit(l); return 0; }
  const p = painter(useColor());
  const seen = l.prompt?.visible;
  const sees = l.older_sitter ? `a picture, saved at ${l.picture}; this sitter is too old to say what it shows` : l.reads_as === 'desktop' ? 'a desktop: a menu bar, top left' : l.reads_as === 'black' ? 'black: asleep, off, or no picture' : l.reads_as === 'none' ? `nothing (${l.why || 'no frame'})`
    : seen ? `the ${l.prompt.kind === 'boot' ? 'FileVault prompt it was taught at a boot' : 'lock screen it was taught'} (${Math.round(l.prompt.match * 100)}%)` : l.prompt?.taught ? 'no menu bar, and not the prompt it was taught' : 'no menu bar (no prompt taught yet)';
  const may = l.older_sitter ? ['not known from here'] : l.reads_as === 'desktop' ? ['never: a desktop'] : seen && l.prompt.kind === 'boot' ? ['yes, once its password is verified:', 'by itself after a boot, or when you ask'] : seen ? ['only when you ask, over SSH:', 'a lock screen is your lock'] : ['no: no password prompt it knows on the picture'];
  const right = ['', `${p.label('IT SEES  ')}${sees}`, ...may.map((m, i) => `${i ? '         ' : p.label('MAY TYPE ')}${seen ? p.fg([158, 206, 106], m) : m}`), ''];
  if (l.prompt && !l.prompt.taught) right.push(p.dim('teach it: housesitter learn-prompt <mac> --i-see-the-field [--filevault at FileVault]'));
  right.push(p.dim(l.from === 'kvm' ? `from the KVM${l.mode ? `, HDMI ${l.mode.join('×')}` : ''}` : `from ${l.from}`));
  const lsrc = frameSource(l.frame);
  if (lsrc && !lsrc.live) right.push(p.fg([247, 118, 142], '⚠ taken without live video — may be stale, not the screen now'));
  right.push(p.dim(l.older_sitter ? 'pressed nothing, typed nothing; it may have nudged the pointer (housesitter adopt updates the sitter)' : 'pressed nothing, typed nothing, changed nothing'));
  console.log(['', ...beside(paintGlimpse(p, opt.private ? null : l.glimpse, { title: 'what the KVM sees', note: opt.private ? 'picture hidden (--private)' : '' }).map((x) => `  ${x}`), right), ''].join('\n'));
  return 0;
}

async function watchKvm(mac) {
  const name = mac.name;
  const sp = Watch.statePath(name);
  const silentMin = Number(opt['silent-min']) || Watch.SILENT_MIN;
  const test = !!opt.test;
  if (opt.status) { const st = Watch.loadState(sp); json ? emit(st) : say(JSON.stringify(st, null, 2)); return 0; }
  const label = Watch.agentLabel(name);
  const agent = path.join(os.homedir(), 'Library', 'LaunchAgents', `${label}.plist`);
  const uid = process.getuid();
  if (opt.install) {
    if (!kvmHost(mac) && !mac.outbox?.gist) throw new Refusal('action-unavailable', `no KVM address or outbox for ${name}; run housesitter adopt ${name} to record an address`);
    fs.mkdirSync(path.dirname(agent), { recursive: true });
    fs.mkdirSync(path.join(os.homedir(), 'Library', 'Logs'), { recursive: true });
    const extra = [...(opt['silent-min'] ? ['--silent-min', String(silentMin)] : []), ...(test ? ['--test'] : [])];
    fs.writeFileSync(agent, Watch.plist({ name, node: Watch.stableNode(process.execPath), bin: Deploy.liveBin(fileURLToPath(import.meta.url)), args: extra }));
    spawnSync('/bin/launchctl', ['bootout', `gui/${uid}/${label}`], { encoding: 'utf8' });
    const r = spawnSync('/bin/launchctl', ['bootstrap', `gui/${uid}`, agent], { encoding: 'utf8' });
    if (r.status !== 0) throw new Refusal('action-failed', `launchctl bootstrap of ${label} failed: ${String(r.stderr).trim() || `exit ${r.status}`}. Run housesitter watch-kvm ${name} --install again, or read the log in ~/Library/Logs`);
    const tells = !!destination(mac.notify);
    if (json) emit({ watching: name, job: label, silent_min: silentMin, tells, ...(tells ? {} : { why: 'no usable ntfy topic', fix: `housesitter adopt ${name} --notify ntfy` }) });
    const messages = tells
      ? `configured to send a message if it's silent for ${silentMin} min and when it's back${test ? ' (TEST messages)' : ''}`
      : `no usable ntfy topic configured for this watch, so it cannot reliably notify you; run housesitter adopt ${name} --notify ntfy`;
    say(`✓ this Mac now checks ${name}'s KVM every minute (${label}); ${messages}`);
    return 0;
  }
  const sh = sitterSsh(mac);
  const by = mac.watch?.by || Controller.hereName();
  const sshAsk = async (a) => {
    const r = await sh(onSitter(mac, `do watch_check '${JSON.stringify(a).replace(/'/g, "'\\''")}'`));
    const j = JSON.parse(String(r.stdout).trim().split('\n').at(-1) || '{}');
    if (!j.ok && /unknown op 'watch_check'/.test(j.result || '')) {
      // A sitter older than 0.2.4: its status still says whether it's looking; it just can't record the watch.
      const o = await sh(onSitter(mac, 'do status'));
      const k = JSON.parse(String(o.stdout).trim().split('\n').at(-1) || '{}');
      if (k.ok) return { status: k.result };
    }
    if (!j.ok) throw new Error(j.result || `ssh exit ${r.status}`);
    return j.result;
  };
  if (opt.uninstall) {
    spawnSync('/bin/launchctl', ['bootout', `gui/${uid}/${label}`], { encoding: 'utf8' });
    if (fs.existsSync(agent)) fs.renameSync(agent, path.join(os.homedir(), '.Trash', `${label}.plist.${Date.now()}`));
    say(`stopped: ${name}'s KVM is no longer watched from this Mac`);
    try { await sshAsk({ by, stop: true }); } catch {
      throw new Refusal('action-failed', `The KVM could not confirm the stop and may warn about a missed check-in. Retry housesitter watch-kvm ${name} --uninstall when it answers.`);
    }
    return 0;
  }
  const store = secretStore();
  const routes = [{ via: 'ssh', ask: sshAsk }];
  if (mac.outbox?.gist) {
    const gh = O.gistClient({ token: () => (mac.outbox.token && store.get(mac.outbox.token)) || O.ghCliToken() });
    routes.push({ via: 'outbox', ask: Watch.outboxAsk({ readStatus: () => O.readStatus(name, mac.outbox, gh), beatMin: mac.outbox.beat_min ?? 10 }) });
  }
  const ask = Watch.askRoutes(routes);
  const n = mac.notify || {};
  const send = (title, body, { email }) => Watch.sendNtfy(n, title, body, { email, token: email ? store.get(n.token || defaultRefs(name).ntfy) : null });
  const tick = async () => {
    const out = await Watch.watchOnce({ name, by, notify: n, ask, send, state: Watch.loadState(sp), now: Date.now(), silentMin, test, probe: opt.once && !fs.existsSync(agent), session: Watch.sessionReport });
    fs.mkdirSync(path.dirname(sp), { recursive: true });
    fs.writeFileSync(sp, JSON.stringify(out.state, null, 2));
    const line = `${new Date().toISOString()} ${out.ok ? `ok via ${out.state.last_via || 'ssh'}` : `silent (${out.why})`}${out.said ? `; said ${out.said}: ${out.state.last_result}` : ''}`;
    json ? emit({ ok: out.ok, via: out.ok ? out.state.last_via || 'ssh' : null, said: out.said, why: out.why || null }) : say(line);
    return out;
  };
  if (opt.once) { await tick(); await agentsPass(); return 0; }
  for (;;) { await tick(); await new Promise((r) => setTimeout(r, 60000)); }
}

async function appleAccount() {
  need(name, 'housesitter apple-account <mac> [--now | --watch | --expect-reboot --why "<reason>" | --install-agent | --uninstall-agent | --status]');
  const bin = Deploy.liveBin(fileURLToPath(import.meta.url));
  if (opt.status) { const s = Apple.readStatus(); if (json) emit(s); else say(`marker: ${s.marker ? `${new Date(s.marker.at).toISOString()} ${s.marker.why}` : 'none'}\nstate: ${JSON.stringify(s.state)}\n${s.audit.map((a) => `${a.at} ${a.event}${a.why ? `: ${a.why}` : ''}`).join('\n') || 'no audit lines yet'}`); return 0; }
  if (opt['expect-reboot']) { const r = Apple.expectReboot({ why: opt.why }); say(`marked: a boot in the next ${Apple.MARKER_MAX_AGE_MS / 3600000} h is one Housesitter coordinated (${r.why}); the prompt after it is filled within ${Apple.WINDOW_MS / 60000} min of that boot`); return 0; }
  if (opt['uninstall-agent']) { const r = Apple.uninstallAgent(); say(`removed ${r.plist}`); return 0; }
  if (opt['install-agent']) {
    const r = await Apple.installAgent({ node: Watch.stableNode(process.execPath), bin, mac: name, env: { PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin', HOME: os.homedir() }, dry: !!opt['dry-run'] });
    if (json) { if (!(!r.ok && !r.dry_run)) emit(r); } else say(r.dry_run ? `would write ${r.plist} and load it:\n${r.text}` : r.ok ? `installed ${r.plist} and loaded it (${Apple.LABEL}); it looks at Setup Assistant while it runs. Log: ${r.log}` : `✗ launchctl would not load it: ${r.error}`);
    if (!r.ok && !r.dry_run) throw new Refusal('action-failed', `launchctl would not load the apple-account agent: ${r.error}`);
    return 0;
  }
  const agent = opt.agent || 'ouroboros';
  if (opt.ouro) process.env.HOUSESITTER_OURO = opt.ouro;
  const send = Rec.realTell({ state: Copilot.stateDir(), agent });
  const tell = async (text) => (await send(text)).ok;
  const hk = Copilot.realDeps({ hackamore: opt.hackamore }).hk;
  const deps = Apple.realDeps({ hk, tell });
  const out = (m) => console.log(`${new Date().toISOString()} apple-account: ${m}`);
  if (opt.watch) { await Apple.watch({ mac: name }, deps, out); return 0; }
  const r = await Apple.attempt({ mac: name, explicit: !!opt.now }, deps);
  if (json) emit(r); else say(`${r.status}${r.why ? `: ${r.why}` : ''}`);
  return ['filled', 'no-dialog', 'left-alone', 'waiting'].includes(r.status) ? 0 : 1; // a refusal to fill is the answer in r.status
}

async function holdCmd() {
  const quiet = !!opt.quiet;
  const dry = !!opt['dry-run'];
  const labels = loadConfig().launchd_disabled ?? null;
  if (labels !== null && !Array.isArray(labels)) throw new Refusal('input-invalid', `launchd_disabled in ${configPath()} must be a list of launchd labels`);
  // The installed job passes --quiet and stays silent; a person who runs it with no list is told where to add one.
  if (labels === null && !dry && !quiet) throw new Refusal('input-invalid', Hold.NO_LIST);
  const unfinished = path.join(Copilot.stateDir(), 'hold.json');
  const asked = Rec.readJson(unfinished, {});
  const rows = labels ? Hold.holdDisabled(labels, { dry, asked, wait: Memory.waitsFor }) : [];
  const failed = rows.some((r) => r.error);
  const text = labels === null ? Hold.NO_LIST : Hold.renderHold(rows) || Hold.ALL_OFF(rows.length);
  if (dry) {
    if (json) emit({ ok: !failed, ...(failed ? { code: 'action-failed', message: 'launchctl would not turn some jobs off: see the rows' } : {}), dry_run: true, nothing_done: true, rows, message: `${text}\n${Hold.PREVIEW}` });
    else console.log(`${text}\n${Hold.PREVIEW}`);
    if (failed) throw new Refusal('action-failed', 'launchctl would not turn some jobs off: see the rows above');
    return 0;
  }
  if (json) emit({ ok: !failed, ...(failed ? { code: 'action-failed', message: 'launchctl would not turn some jobs off: see the rows' } : {}), rows });
  else if (Hold.acted(rows).length) say(text);
  else if (labels !== null && !quiet) say(text);
  if (labels) Rec.writeJson(unfinished, asked); // after the rows, so a full disk can't hide them
  if (failed) throw new Refusal('action-failed', 'launchctl would not turn some jobs off: see the rows above');
  return 0;
}

const CHECK_IN = 'bot.ouro.housesitter.check-in';
// The jobs that add the memory job. It goes with the last of them.
const MEMORY_KEEPERS = [CHECK_IN, Rec.AGENTS.heartbeat.label];

// The job that looks after apps macOS paused for want of memory. Never able to fail the job that calls it, which tries again.
async function keepMemoryWatch() {
  const live = Deploy.liveBin(fileURLToPath(import.meta.url));
  const r = await Memory.keepWatching({ node: Watch.stableNode(process.execPath), program: path.join(path.dirname(live), '..', 'src', 'memory.mjs'), state: Copilot.stateDir() }).catch((e) => ({ ok: false, error: e.message }));
  if (!r.ok) console.error(`housesitter: could not add ${Memory.WATCH}, which looks after paused apps: ${r.error}`);
}

// The release that has just gone live does this, not the older one still running this job.
function updateKvmsFromLive() {
  const r = spawnSync(process.execPath, [Deploy.liveBin(fileURLToPath(import.meta.url)), 'update-kvm', '--quiet'], { encoding: 'utf8', env: { ...process.env, HOUSESITTER_JOB: 'deploy' } });
  for (const s of [r.stdout, r.stderr]) if (s?.trim()) say(s.trim());
}

// The hourly job that keeps a tool on its newest release.
function updaterFor(name, clone) {
  const node = Watch.stableNode(process.execPath);
  const updater = { label: Deploy.updaterLabel(name), program: [node, path.join(Deploy.currentLink('housesitter'), Deploy.TARGETS.housesitter.bin), 'deploy', name, ...(clone ? ['--clone', path.resolve(clone)] : []), '--quiet', '--why', `this Mac keeps ${name} on its newest release`], env: { PATH: `${path.dirname(node)}:/usr/bin:/bin:/usr/sbin`, HOME: os.homedir(), ...(process.env.HOUSESITTER_CONFIG ? { HOUSESITTER_CONFIG: path.resolve(process.env.HOUSESITTER_CONFIG) } : {}) }, every: 3600, interactive: true, logName: `housesitter-deploy-${name}.launchd.log` };
  return { node, updater };
}

// The hourly update of Housesitter ends in `update-kvm` from the release that has just gone live, so a Mac without Shepherd
// gets it in the same run that brings this release, before anything can report it missing.
async function addShepherd() {
  if (!(await shepherdJob())?.missing) return;
  try {
    const r = await installShepherd({ ...updaterFor('shepherd'), why: 'every Mac that updates Housesitter by itself has Shepherd', byItself: true });
    if (!r.ok) throw new Error(`launchctl would not load ${r.label}: ${r.error}`);
    for (const l of shepherdInstalled(r)) say(l);
  } catch (e) { console.error(`housesitter: Shepherd was not added: ${e.message}`); }
}

// The drill on a KVM, where the sitter reads it: { mac }, with why when it isn't known to be there, and never when it can't be.
async function markDrill(d, on) {
  const mac = macConfig(on);
  if (!fs.existsSync(sshKeyPath(mac.name))) return { mac: mac.name, never: true, why: 'this Mac has no root key for it' };
  const r = await sshRunner(mac.name, kvmHost(mac), { check: true })('cd /userdata/ouro/housesitter 2>/dev/null || exit 3; cat >drill.json.new && mv drill.json.new drill.json', `${JSON.stringify(d)}\n`);
  if (r.status === 3) return { mac: mac.name, never: true, why: "Housesitter doesn't live on it" };
  return { mac: mac.name, ...(r.status === 0 ? {} : { why: r.stderr.trim().split('\n').at(-1) || 'it did not answer over SSH' }) };
}

// `strand <mac> [--from <mac>]`: Housesitter lives on this Mac's KVM too, or moves there to ouro-v2 (src/strand.mjs).
async function addStrand() {
  need(name, 'housesitter strand <mac>');
  const reach = (n) => {
    const mac = macConfig(n), address = kvmHost(mac);
    if (!address || !fs.existsSync(sshKeyPath(mac.name))) throw new Refusal('action-failed', `this Mac has no root key or address for ${n}'s KVM. Run this on a Mac that has them, or give this one them: housesitter controller add ${n} <this Mac>`);
    return { name: mac.name, host: mac.watch?.by, ssh: sshRunner(mac.name, address, { check: true, run: (c, a, o) => spawnSync(c, a, { ...o, timeout: 15 * 60000 }) }) };
  };
  const to = reach(name);
  if (!to.host) throw new Refusal('input-invalid', `the config doesn't say which hostname ${to.name} has, and Housesitter knows a Mac's messages and heartbeat by it. Set macs.${to.name}.watch.by to what \`hostname -s\` prints on that Mac`);
  const r = await strand({ ...to, from: opt.from ? reach(opt.from) : null, dryRun: !!opt['dry-run'], say: json ? undefined : say });
  if (json) emit(r.ok ? r : { ...r, code: 'action-failed', message: r.text }); else say(`${r.ok ? '✓' : '✗'} ${r.text}`);
  return r.ok ? 0 : 1;
}

// `update-kvm [mac]`: this release's sitter, page and plugin on one KVM, or on every KVM whose root key is on this Mac.
async function updateKvms() {
  const macs = loadConfig().macs ?? {}, own = (n) => fs.existsSync(sshKeyPath(n)) && kvmHost(macs[n]) && !macs[n].kvm?.sitter_home;
  const mac = name && macConfig(name);
  if (mac) {
    if (mac.kvm?.sitter_home) throw new Refusal('input-invalid', `${name}'s sitter is in a folder of its own (kvm.sitter_home), which update-kvm does not update`);
    if (!own(mac.name)) throw new Refusal('action-failed', `this Mac has no root key or address for ${name}'s KVM. Run update-kvm on a Mac that has them, or on that Mac: housesitter controller add ${name} <this Mac>`);
  }
  const results = [];
  for (const n of mac ? [mac.name] : Object.keys(macs).filter(own)) {
    const ssh = sshRunner(n, kvmHost(macs[n]), { check: true, run: (c, a, o) => spawnSync(c, a, { ...o, timeout: KvmUpdate.SSH_TIMEOUT_MS }) });
    const r = await KvmUpdate.updateKvm({ name: n, ssh, dryRun: !!opt['dry-run'], retry: !opt.quiet });
    results.push(r);
    if (!json && (!opt.quiet || !r.ok || r.sitter.updated || r.plugin?.previous)) say(`${r.ok ? '✓' : r.later ? '○' : '✗'} ${r.text}`);
  }
  if (json) emit({ ok: results.every((r) => r.ok), kvms: results });
  else if (!results.length && !opt.quiet) say("This Mac has the root key of no KVM, so there is nothing to update. housesitter status <mac> says whether one is behind");
  if (opt['dry-run']) return 0;
  if (process.env.HOUSESITTER_JOB === 'deploy') {
    const f = path.join(Copilot.stateDir(), 'kvm-updates.json'), before = Rec.readJson(f) ?? {};
    let saved = JSON.stringify(before);
    const save = (next) => {
      const data = JSON.stringify(next);
      if (data === saved) return;
      const tmp = `${f}.${process.pid}.part`;
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(tmp, data);
      fs.renameSync(tmp, f);
      saved = data;
    };
    const after = await KvmUpdate.tellOfUpdates(results, before, Rec.realTell({ state: Copilot.stateDir(), ...(loadConfig().fleet?.tell ? { agent: loadConfig().fleet.tell } : {}), notice: null }), undefined, json ? undefined : (text) => say(`✓ ${text}`), save);
    save(after);
    return 0;
  }
  return results.every((r) => r.ok) ? 0 : 1;
}

// The job that does what Housesitter asks of this Mac, on one whose owner said so. Never able to fail the check-in, which tries again.
async function keepHands(on) {
  try {
    const live = Deploy.liveBin(fileURLToPath(import.meta.url));
    const r = on ? await MacJobs.keepHands({ node: Watch.stableNode(process.execPath), program: path.join(path.dirname(live), '..', 'src', 'mac-jobs.mjs') })
      : fs.existsSync(Rec.agentPath(MacJobs.HANDS)) ? await Rec.uninstallAgent({ label: MacJobs.HANDS }) : { ok: true };
    if (!r.ok) throw new Error(r.error);
  } catch (e) { console.error(`housesitter: could not ${on ? 'add' : 'remove'} ${MacJobs.HANDS}, which does what Housesitter asks of this Mac: ${e.message}`); }
}

// Has this Mac a job a check-in adds, or the settings folder that even one by hand makes? A folder that can't be read is an
// error, never a no. The heartbeat adds the memory job too, and keeps it. launchd may hold a job whose file is gone.
async function everCheckedIn() {
  const there = (f) => fs.lstatSync(f, { throwIfNoEntry: false });
  const jobs = [CHECK_IN, Rec.SWEEP, MacJobs.HANDS, ...(there(Rec.agentPath(Rec.AGENTS.heartbeat.label)) ? [] : [Memory.WATCH])];
  const files = [path.dirname(configPath()), ...jobs.map((l) => Rec.agentPath(l)), SPOTLIGHT_JOB, MARKS_JOB, PUSH_LINE_JOB];
  return files.some(there) || (await Rec.agentState(CHECK_IN)) !== 'none';
}

// `fleet check-in`: this Mac on the page every KVM serves to your phone (device/page.py). --install repeats it every minute.
async function fleetCheckIn(opt, json, password = null) {
  if (opt['dry-run']) throw new Refusal('input-invalid', 'fleet check-in: --dry-run is not supported; nothing was sent, installed or removed.');
  if (opt.kind != null && !['personal', 'work'].includes(opt.kind)) throw new Refusal('input-invalid', `--kind is personal or work; got ${opt.kind}`);
  if (opt.install && opt.uninstall) throw new Refusal('input-invalid', 'fleet check-in: choose --install or --uninstall, not both.');
  if (opt.house != null && !['on', 'off'].includes(opt.house)) throw new Refusal('input-invalid', `--house is on or off; got ${opt.house}`);
  if (opt.house && !opt.install) throw new Refusal('input-invalid', `--house ${opt.house} is saved for the job that checks in every minute, so give it with --install`);
  if (opt.hands != null && !['on', 'off'].includes(opt.hands)) throw new Refusal('input-invalid', `--hands is on or off; got ${opt.hands}`);
  if (opt.hands && !opt.install) throw new Refusal('input-invalid', `--hands ${opt.hands} is saved for the job that checks in every minute, so give it with --install`);
  const label = CHECK_IN;
  if (opt.uninstall && !await everCheckedIn()) {
    if (json) emit({ told: [], nothing_installed: true, spotlight: { ok: true, changed: false }, marks: { ok: true, changed: false } }); else if (!opt.quiet) say("Nothing to uninstall: this Mac doesn't check in");
    return 0;
  }
  if (opt.uninstall) {
    const r = await Rec.uninstallAgent({ label });
    if (!r.ok) throw new Refusal('action-failed', `launchctl would not unload ${label}: ${r.error}`);
    if (await dropCleaner()) say("✓ removed build-sweep, which cleaned this Mac's disk: a check-in had added it");
  }
  const cfg = loadConfig();
  // Installed without a name, it gets a good one, and keeps it. A config another tool generates is not ours to add to.
  const as = opt.as || (opt.install && !cfg.fleet?.name && !cfg._generated ? CheckIn.goodName(opt.agent || cfg.fleet?.agent) : null);
  const said = Object.fromEntries(Object.entries({ name: as, kind: opt.kind, agent: opt.agent, tell: opt.tell, house: opt.house, hands: opt.hands }).filter(([, v]) => v));
  const fleet = { ...cfg.fleet, ...said };
  if (opt.install && cfg._generated && JSON.stringify(fleet) !== JSON.stringify(cfg.fleet ?? {})) {
    throw new Refusal('action-failed', `nothing was sent or installed: settings saved in ${configPath()} would be lost, because it is ${cfg._generated}. Add "fleet": ${JSON.stringify(fleet)} at the source, then run fleet check-in --install without them`);
  }
  const job = launchdJob === label;
  const sending = job && !opt.uninstall && CheckIn.takes(fleet.tell) ? keepAsked(fleet, path.dirname(configPath())) : null;
  try { return await checkInThisMac({ opt, json, password, cfg, fleet, said, job, sending }); }
  finally { await sending?.stop(); }
}

async function checkInThisMac({ opt, json, password, cfg, fleet, said, job, sending }) {
  const label = CHECK_IN;
  const notHouse = fleet.house === 'on' && !opt.uninstall ? CheckIn.notForHouse(fleet) : null;
  if (notHouse && opt.house) throw new Refusal('input-invalid', `--house on: ${notHouse}. Nothing was sent or installed`);
  if (notHouse && !opt.quiet && !json) say(`○ not checking in for the house: ${notHouse}`);
  // First, and from what it already knows: it must get out when Tailscale or every KVM is down.
  const house = fleet.house === 'on' && !opt.uninstall && !notHouse, phones = path.join(path.dirname(configPath()), 'house.json');
  const kept = Rec.readJson(phones) ?? [], saved = house ? kept : [];
  // Only the job that runs each minute says whether the agent can answer. After one word from a run by hand, nobody
  // would go on saying it, and 15 minutes later the phone would hear that the agent can't answer.
  const answered = path.join(path.dirname(phones), 'house-agent-answered.json');
  const retired = opt.uninstall || (job && notHouse !== CheckIn.UNSAID) ? await CheckIn.watching(path.join(path.dirname(phones), 'house-agent.json'), house ? fleet.agent : null, kept) : true;
  const heldFile = path.join(path.dirname(phones), 'agent-notices-not-sent.json');
  const { known, held } = await CheckIn.stillHere(saved, { report: job && house ? CheckIn.agentReport(fleet.agent, { file: answered }) : null });
  CheckIn.keepHeld(heldFile, held);
  // The rest can take minutes when an agent is slow to take a message, and launchd starts no second run meanwhile.
  if (job && house && fleet.agent) setInterval(async () => CheckIn.keepHeld(heldFile, (await CheckIn.stillHere(Rec.readJson(phones) ?? [], { report: CheckIn.agentReport(fleet.agent, { file: answered }) })).held), 60000).unref();
  const spotlight = opt.install || opt.uninstall ? setSpotlightJob({ remove: !!opt.uninstall, password }) : null;
  if (spotlight?.changed) say(opt.uninstall ? '✓ nothing adds to the folders Spotlight skips any more; those on its list stay' : "✓ Spotlight stays out of agents' folders, and is kept out");
  if (spotlight && !spotlight.ok) say(`✗ Spotlight job ${opt.uninstall ? 'not removed' : "not installed, so Spotlight still indexes agents' folders"}: ${spotlight.why}. It needs an administrator's password: run housesitter fleet check-in --${opt.uninstall ? 'uninstall' : 'install'} in Terminal, or with SUDO_ASKPASS set`);
  const marks = opt.install || opt.uninstall ? setMarksJob({ remove: !!opt.uninstall, password }) : null;
  if (marks?.changed) say(opt.uninstall ? "✓ removed the job that clears macOS's paused marks" : "✓ macOS's memory box can be closed: a job clears the paused mark that keeps it up");
  if (marks && !marks.ok) say(`✗ the job that clears macOS's paused marks was not ${opt.uninstall ? 'removed' : "installed, so macOS's memory box can stay on the screen"}: ${marks.why}. It needs an administrator's password: run housesitter fleet check-in --${opt.uninstall ? 'uninstall' : 'install'} in Terminal, or with SUDO_ASKPASS set`);
  const mac = opt.install || opt.uninstall ? workMac(fleet.kind) : workMacKept(fleet.kind), noLine = !!opt.uninstall || !!mac.why;
  const line = (opt.install && !mac.unsaid) || (opt.uninstall && !keptByHand(mac)) ? setPushLineJob({ remove: noLine, password }) : null;
  if (opt.install && mac.unsaid) say(`○ macOS did not say whether an organisation manages this Mac, so nothing was changed about its line to Apple: run housesitter push-line --install if it gets texts`);
  if (opt.uninstall && !line) say("○ the job that keeps this Mac's line to Apple open stays, because it was installed by itself: housesitter push-line --uninstall takes it off");
  if (line?.changed) say(noLine ? "✓ removed the job that keeps this Mac's line to Apple open" : "✓ a job keeps this Mac's line to Apple open, so texts don't wait when it has been quiet");
  if (line && !line.ok) say(`✗ the job that keeps this Mac's line to Apple open was not ${noLine ? 'removed' : 'installed, so texts can wait up to 10 minutes'}: ${line.why}. It needs an administrator's password: run housesitter push-line --${noLine ? 'uninstall' : 'install'} in Terminal, or with SUDO_ASKPASS set`);
  // A fleet display name alone is not a destination for private folder names.
  const diskAgent = fleet.tell || process.env.HOUSESITTER_AGENT || cfg.agent;
  const checkDisk = async () => {
    if (!job || opt.uninstall || !diskAgent) return;
    try { await warnOfDisk({ state: Copilot.stateDir(), agent: diskAgent, name: fleet.name || os.hostname(), disk: cfg.disk_prune }); }
    catch (e) { console.error(`Could not check disk space: ${e.message}. The next check-in will try again.`); }
  };
  if (opt.uninstall) await Memory.stopWatching({ keepers: MEMORY_KEEPERS });
  else if (job) await keepMemoryWatch(); // not --install, which may yet fail and leave it without its keeper
  // Saved first: what comes next can stop at a Tailscale that is down, and the job that runs each minute goes by what is saved.
  const hands = opt.uninstall ? 'off' : opt.hands;
  if (hands && !cfg._generated && (cfg.fleet?.hands ?? 'off') !== hands) saveConfig({ ...loadConfig(), fleet: { ...cfg.fleet, hands } });
  if (opt.uninstall || opt.install || job) await keepHands(!opt.uninstall && fleet.hands === 'on');
  let kvms, net;
  const lastNet = path.join(path.dirname(silentKvmsPath()), 'check-in-tailnet.json');
  try {
    net = CheckIn.tailnet();
    kvms = await CheckIn.heardFrom(CheckIn.kvmsOf(net.status), net);
    if (net.odd) console.error(`Tailscale answered "${net.odd}" at first, and its status when asked again.`);
  } catch (e) {
    if (!(e instanceof CheckIn.TailnetUnavailable)) throw e;
    const again = job ? CheckIn.netAgain(Rec.readJson(lastNet)) : null;
    if (again) { net = again; kvms = await CheckIn.heardFrom(again.kvms, again); }
    if (!kvms?.some((k) => k.silent)) { await checkDisk(); throw new Refusal('action-failed', `${e.message}, then run this again`, { cause: e }); }
    console.error(`${e.message}. Checking in with the KVMs it named last time.`);
  }
  if (job && net.status) {
    const now = CheckIn.lastNet(net);
    try { if (JSON.stringify(now) !== JSON.stringify(Rec.readJson(lastNet))) fs.writeFileSync(lastNet, JSON.stringify(now)); }
    catch (e) { console.error(`the KVMs were not saved for a check-in without Tailscale: ${e.message}`); }
  }
  // On a new Mac the check-in can save prompts and phones before saveConfig makes their folder.
  fs.mkdirSync(path.dirname(phones), { recursive: true, mode: 0o700 });
  // Prompts that cannot be saved look new at every check, so the page would never name one: a second place to save them.
  const promptFiles = [path.dirname(silentKvmsPath()), Copilot.stateDir()].map((d) => path.join(d, 'check-in-prompts.json'));
  const { file: saveTo, refused } = opt.uninstall ? { file: promptFiles[0], refused: [] } : Prompts.whereToSave(promptFiles);
  if (refused.length) console.error(`Open prompts cannot be saved: ${refused.join('; ')}. ${saveTo ? `They are saved in ${saveTo} for now` : 'The page cannot say which are waiting'}. Make the file writable for this user`);
  const promptsFile = saveTo ?? promptFiles[0], seen = Prompts.savedPrompts(promptsFile);
  // Only the worker below reads words, since each read may open a tab in Orca. A box it has not read yet counts as waiting.
  const { say: prompts } = opt.uninstall ? { say: [] } : await Prompts.openPrompts(seen, { ...Prompts.realDeps({}), words: async () => null, loginSession: undefined, looked: Prompts.lookedAt(Copilot.stateDir()) }).catch((e) => { console.error(`the windows could not be read, so an open prompt is not reported: ${e.message}`); return { say: [] }; });
  // Only --install and the job add a cleaner: a check-in by hand never installs one.
  const cleaner = opt.uninstall ? null : await (opt.install || job ? keepCleaner({ job: sweepJob() }) : diskCleaner());
  if (cleaner?.added) say("✓ build-sweep now cleans idle build output off this Mac's disk by itself (housesitter build-sweep --dry-run lists what it would remove)");
  if (cleaner?.failed) console.error(`build-sweep, which cleans this Mac's disk, was not added: ${cleaner.failed}. Run housesitter doctor on this Mac`);
  const rec = CheckIn.record({ fleet, prompts: opt.uninstall ? prompts : [...prompts, ...(saveTo ? [] : ['it cannot save which prompts are open, so one may be waiting on its screen']), ...await Memory.memoryProblems(Copilot.stateDir()), ...shepherdProblems(await shepherdJob(), path.join(Copilot.stateDir(), 'shepherd-updates.json')), ...[opt.uninstall ? null : pushLineFinding(mac)].filter(Boolean)], freeGb: diskAgent && agentKnows(Copilot.stateDir()) ? undefined : CheckIn.diskFreeGb(), sleeps: CheckIn.maySleep(), gone: !!opt.uninstall, cleaner, spotlight: fleet.kind === 'work' ? null : spotlightProblem() });
  const answers = await CheckIn.checkIn({ ...rec, ...(house ? { house, watch_agent: !!fleet.agent } : {}), ...(!opt.uninstall && CheckIn.takes(fleet.tell) ? { takes: true } : {}) }, kvms,
    { fetchFn: net.fetchFn, onAsked: (kvm, asked, started) => sending?.answer(kvm, asked, started, net) });
  if (!sending && fleet.tell && !opt.uninstall) await shareAsked(fleet.tell, rec.agent, path.dirname(phones))(answers, net);
  const told = answers.map(({ house: _, asked: __, ...t }) => t);
  const allPhones = house ? CheckIn.housePhones(known, answers) : [];
  if (house && JSON.stringify(allPhones) !== JSON.stringify(saved)) fs.writeFileSync(phones, JSON.stringify(allPhones), { mode: 0o600 });
  // The worker owns prompt snapshots and delivery; a slow login lookup cannot delay this job's next run.
  if (!opt.uninstall) {
    try {
      startPromptJob(Copilot.stateDir(), { kind: 'check-in', file: promptsFile, name: rec.name,
        kvm: ownKvm(cfg), agent: fleet.tell, close: job });
    } catch (e) { console.error(`Could not start prompt observation: ${e.message}; the next check-in will try again`); }
  }
  if (fleet.tell && !opt.uninstall) {
    const f = silentKvmsPath();
    const before = Watch.loadState(f);
    const after = await CheckIn.tellOfSilence(kvms, before, Rec.realTell({ state: Copilot.stateDir(), agent: fleet.tell, notice: null }));
    if (JSON.stringify(after) !== JSON.stringify(before)) fs.writeFileSync(f, JSON.stringify(after));
  }
  await checkDisk();
  if (opt.install) {
    if (Object.keys(said).length) saveConfig({ ...loadConfig(), fleet });
    const r = await Rec.installAgent({ label, program: [Watch.stableNode(process.execPath), Deploy.liveBin(fileURLToPath(import.meta.url)), 'fleet', 'check-in', '--quiet'], env: { PATH: '/usr/bin:/bin:/usr/sbin', HOME: os.homedir() }, every: 60, logName: 'housesitter-check-in.launchd.log' });
    if (!r.ok) throw new Refusal('action-failed', `launchctl would not load ${label}: ${r.error}`);
    say(r.held ? Rec.recoveryLine(r) : '✓ this Mac now checks in every minute');
    if (house && !r.held) {
      if (opt.house && !json) {
        say((await CheckIn.stillHere(allPhones)).received ? '✓ your iPhone hears once if the whole house goes quiet, and once when it is back'
          : `○ this Mac will check in for the house each minute, but ${allPhones.length ? 'the Worker has not confirmed your iPhone yet; a KVM names it each minute' : 'no KVM has your iPhone yet: open the Housesitter app on it and allow notifications'}`);
      }
      const report = CheckIn.agentReport(fleet.agent, { file: answered }); // the job goes on saying it from here
      const { watched, held } = report ? await CheckIn.stillHere(Rec.readJson(phones) ?? [], { report }) : {};
      if (report?.ready === null) say(`○ couldn't find out now whether ${fleet.agent} can answer; this Mac asks again each minute`);
      else if (report) say(watched ? `${held ? `○ your iPhone isn't told yet when ${fleet.agent} can't answer: the Worker only writes that down for now` : `✓ your iPhone hears if ${fleet.agent} can't answer on any of its Macs for 15 minutes`}; on this one it ${report.ready ? 'can' : "can't"} now`
        : `○ nothing watches whether ${fleet.agent} can answer yet: the KVM or the Worker needs an update, or this Mac isn't signed in to Tailscale as the owner`);
    }
  }
  if (json) emit({ told, ...(spotlight ? { spotlight } : {}), ...(marks ? { marks } : {}), ...(line ? { push_line: line } : {}) });
  else for (const t of told) { if (!opt.quiet || !t.ok) say(t.ok ? `✓ ${opt.uninstall ? 'off' : 'on'} the page at https://${t.kvm}:${CheckIn.PAGE_PORT}` : `✗ ${t.kvm}: ${t.why}`); }
  if (!told.length && !opt.quiet) say(`No KVM on this tailnet yet: nothing online is tagged ${CheckIn.TAG}. This Mac checks in with one as soon as it joins (docs/tailscale.md)`);
  // Last, so that a Worker nobody can reach never keeps this Mac on the page or its jobs in place.
  if (opt.uninstall && !retired) throw new Refusal('action-failed', "this Mac no longer checks in, but your iPhone may still hear that its agent can't answer: the Worker did not confirm that this copy is gone. Run housesitter fleet check-in --uninstall again when it is online");
  // A launchd job's other failures end in 0 because they were told. This one reached nobody, so agent-health has to see it.
  if (job && !saveTo && !told.some((t) => t.ok)) throw new Refusal('action-failed', 'open prompts cannot be saved, and no KVM took the check-in that says so');
  return told.every((t) => t.ok) && saveTo && spotlight?.ok !== false && marks?.ok !== false && line?.ok !== false ? 0 : 1;
}

// build-sweep's launchd job, which `build-sweep --install` and a check-in both add.
const sweepJob = () => ({ label: Rec.SWEEP, program: [Watch.stableNode(process.execPath), Deploy.liveBin(fileURLToPath(import.meta.url)), 'build-sweep', '--if-due', '--quiet'], env: { PATH: '/usr/bin:/bin:/usr/sbin', HOME: os.homedir() }, every: 600, interactive: true, logName: 'housesitter-build-sweep.launchd.log' });

// `build-sweep`: only disk-prune's build-output stage (src/disk-prune.mjs `buildSweep`), over the worktrees of every repository
// under `disk_prune.repo_roots`. --install writes its launchd job, which runs it with --if-due every ten minutes.
async function buildSweepCmd() {
  if (opt.install || opt.uninstall) {
    const r = await sweepByHand({ job: { ...sweepJob(), dry: !!opt['dry-run'] }, remove: !!opt.uninstall });
    if (!r.ok) throw new Refusal('action-failed', `launchctl would not load ${r.label}: ${r.error}`);
    if (json) emit(r); else say(r.held ? `not installed: ${r.skipped}` : r.dry_run ? `would ${opt.uninstall ? 'unload and remove' : 'write and load'} ${r.plist}` : opt.uninstall ? `removed ${r.plist}` : `installed ${r.plist} and loaded it: a run each day, and every 10 min under the disk floor`);
    return 0;
  }
  if (!opt.now && !opt['if-due'] && !opt['dry-run']) throw new Refusal('input-invalid', 'build-sweep removes files, so say when: --now runs it now, --dry-run lists what it would remove, --install runs it daily, and every 10 min under the disk floor (disk_prune.floor_gib).');
  const hostDisk = loadConfig().disk_prune || {};
  const dd = Disk.realDiskDeps({ state: Copilot.stateDir(), ...Disk.repoRootsOf(hostDisk) });
  const r = await Disk.runBuildSweep({ dry_run: !!opt['dry-run'], if_due: !!opt['if-due'], t: Disk.diskPruneSettings(hostDisk) }, dd, (l) => { if (!json && !opt.quiet) console.log(l); });
  if (json) emit(r);
  else if (!opt.quiet || r.removed?.length) say(Disk.buildSweepSummary(r));
  return 0;
}

// `push-line`: the root job that keeps this Mac's line to Apple open (src/push-line.mjs), on any Mac that gets texts. It needs no KVM and no Tailscale.
function pushLineCmd() {
  const r = pushLineCommand({ install: !!opt.install, uninstall: !!opt.uninstall, kind: loadConfig().fleet?.kind });
  if (r.refused) throw new Refusal(r.refused, r.why);
  const { changed, problem, work_mac: work } = r;
  if (json) emit(r);
  else if (opt.uninstall) say(changed ? "removed the job that keeps this Mac's line to Apple open; texts can wait up to 10 minutes" : 'there was no job to remove');
  else if (problem) say(problem);
  else if (work) say(`this is a work Mac (${work}), so it doesn't get the job that keeps its line to Apple open`);
  else say(changed ? "installed: texts to this Mac don't wait when its line to Apple has died, and the job starts by itself after a restart" : "working: this Mac's line to Apple is kept open");
  return problem ? 3 : 0;
}

async function steerCmd() {
  if (opt['dry-run'] && (opt.uninstall || opt.repair)) throw new Refusal('input-invalid', 'steer: --dry-run cannot preview --uninstall or --repair; nothing was changed.');
  const deps = Steer.realSteerDeps();
  const bin = Deploy.liveBin(fileURLToPath(import.meta.url));
  if (!!opt.install || !!opt.uninstall) {
    const a = Rec.AGENTS.steer;
    const r = opt.uninstall ? await Rec.uninstallAgent({ label: a.label }) : await Rec.installAgent({ label: a.label, program: [Watch.stableNode(process.execPath), bin, ...a.args], env: { PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin', HOME: os.homedir() }, every: a.every, minutes: a.minutes, logName: a.logName, dry: !!opt['dry-run'] });
    if (json) { if (!(!r.ok && !r.dry_run && !opt.uninstall)) emit(r); } else say(opt.uninstall ? `removed ${r.plist}` : r.dry_run ? `would write ${r.plist} and load it` : r.ok ? `installed ${r.plist} and loaded it (${a.label})` : `✗ launchctl would not load it: ${r.error}`);
    if (!r.ok && !r.dry_run && !opt.uninstall) throw new Refusal('action-failed', `launchctl would not load it: ${r.error}`);
    return 0;
  }
  const r = await Steer.pass({ repair: !!opt.repair, sessions: !opt['no-sessions'], peer: opt.peer }, deps, (l) => { if (!json && !opt.quiet) console.log(l); });
  const ok = r.bad.length === 0;
  if (json) emit({ ok, problems: r.bad.map((b) => b.code), ...r.facts, repaired: r.repaired });
  else if (!opt.quiet || !ok) {
    say(Steer.renderFacts(r.facts, r.bad));
    if (r.facts.peer) say(`peer         ${r.facts.peer.name}: ${r.facts.peer.online ? `online, ${r.facts.peer.activeSessionCount} active sessions` : 'OFFLINE or not listed'}`);
    if (!!opt.list && r.facts.sessions) for (const s of r.facts.sessions.rows) say(`  ${s.id.slice(0, 8)}  ${String(s.status).padEnd(9)} ${String(s.detail || '').padEnd(22).slice(0, 22)} ${String(s.title || '').slice(0, 70)}`);
  }
  return ok ? 0 : 1;
}

async function laptopArrival() {
  const file = path.resolve(opt.config || path.join(os.homedir(), '.config', 'housesitter', 'laptop-arrival.json'));
  const bin = Deploy.liveBin(fileURLToPath(import.meta.url));
  if (!!opt.install || !!opt.uninstall) {
    const args = ['laptop-arrival', '--config', file, '--quiet'];
    const r = opt.uninstall ? await Rec.uninstallAgent({ label: Arrival.LABEL }) : await Rec.installAgent({ label: Arrival.LABEL, program: [Watch.stableNode(process.execPath), bin, ...args], env: { PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin', HOME: os.homedir() }, every: Arrival.EVERY_SEC, logName: 'housesitter-laptop-arrival.launchd.log', dry: !!opt['dry-run'] });
    if (json) { if (!(!r.ok && !r.dry_run && !opt.uninstall)) emit(r); } else say(opt.uninstall ? `removed ${r.plist}` : r.dry_run ? `would write ${r.plist} and load it` : r.ok ? `installed ${r.plist} and loaded it (${Arrival.LABEL}); every minute it checks whether the laptop is back, with no model turns` : `✗ launchctl would not load it: ${r.error}`);
    if (!r.ok && !r.dry_run && !opt.uninstall) throw new Refusal('action-failed', `launchctl would not load it: ${r.error}`);
    return 0;
  }
  let cfg;
  try { cfg = Arrival.loadConfig(file); } catch (e) {
    if (!opt['dry-run'] || !/no config/.test(e.message)) throw new Refusal('input-invalid', e.message);
    const line = `laptop-arrival: dry run; nothing was done. There is no config at ${file}, so there is nothing to check. Without --dry-run this brings a returning Mac up to date and tells the agent once; the agent is the one who sees it.`;
    if (json) emit({ ok: true, dry_run: true, nothing_done: true, message: line }); else console.log(line);
    return 0;
  }
  const deps = Arrival.realArrivalDeps(cfg);
  deps.sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  if (opt.status) { const st = deps.readState(); json ? emit(st) : say(JSON.stringify(st, null, 2)); return 0; }
  const r = await Arrival.pass({ cfg, dry_run: !!opt['dry-run'] }, deps, (l) => { if (!json && !opt.quiet && !opt['dry-run']) console.log(l); });
  if (json) emit({ action: r.action, why: r.why || null, steps: r.steps || null }); else if (!opt.quiet || !!opt['dry-run']) say(Arrival.renderPass(r));
  return r.steps && Object.values(r.steps).some((s) => s.status === 'fail') ? 1 : 0;
}

async function restartCopilot() {
  const sec = (f, d) => (opt[f] == null ? d : Number(opt[f]) * 1000);
  const app = opt.app || Copilot.DEFAULT_APP;
  const opts = {
    app, why: opt.why, also: opt.also ?? [], skip: opt.skip ?? [], resume: !!opt.resume, sigterm: !!opt.sigterm, dry_run: !!opt['dry-run'], open_at_login: !!opt['open-at-login'],
    stand_in: app !== Copilot.DEFAULT_APP && !opt['copilot-home'],
    t: { settle: sec('settle', Copilot.T.settle), settleMax: sec('settle-max', Copilot.T.settleMax), grace: sec('grace', Copilot.T.grace), person: sec('person-wait', Copilot.T.person) },
  };
  if (opts.skip.some((id) => id.length < 8)) throw new Refusal('input-invalid', '--skip takes a session id or its first 8 characters or more');
  if ([opts.t.settle, opts.t.settleMax, opts.t.grace, opts.t.person].some((n) => !Number.isFinite(n) || n < 0)) throw new Refusal('input-invalid', '--settle, --settle-max, --grace and --person-wait take a number of seconds');
  const stateDir = Copilot.stateDir();
  if (opt.status) {
    const gd = Copilot.realDeps({ state: stateDir });
    const live = await Copilot.appLiveness(gd, app);
    if (app === Copilot.DEFAULT_APP) await RestartGuards.settleSchedules(gd, Date.parse(live.started_at || '')).catch((e) => console.error(`housesitter: could not look again at the schedules since the last restart: ${e.message}`));
    const s = Copilot.readState(stateDir);
    const rec = Rec.readRecovery(stateDir);
    const agents = await Agents.checkAgents();
    const prompts = await Prompts.readPromptsNow(stateDir, Prompts.realDeps({ state: stateDir }));
    const up = { ...live, keep_open: loadConfig().keep_app_open === true };
    if (json) emit({ ...s, live: up, agents, login_jobs: AfterBoot.readAfterBoot(stateDir), prompts, macos_update: OsUp.readOs(stateDir), recovery: rec }); else say(`${Copilot.renderLive(up)}\n${Agents.renderAgents(agents)}\n${AfterBoot.renderAfterBoot(AfterBoot.readAfterBoot(stateDir))}\n${Prompts.renderPrompts(prompts)}\n${OsUp.renderOs(OsUp.readOs(stateDir))}\n${Copilot.renderState(s)}\n${Rec.renderRecovery(rec, live)}`);
    return 0; // read-only: the exit code says the status was read; a failed restart is in the text and in --json (state, failed)
  }
  if (opt.cancel) {
    const busy = Copilot.runInProgress(stateDir);
    if (!busy) { if (json) emit({ ok: true, cancelled: false, why: 'no restart is running' }); else say('no restart is running; nothing to call off'); return 0; }
    const r = await Copilot.cancelRun({ stateDir });
    if (json) { if (r.ok) emit(r); } else say(r.ok ? `called off: ${r.state.failed.why}` : `✗ ${r.why}`);
    if (!r.ok) throw new Refusal('action-failed', r.why);
    return 0;
  }
  if (!!opt['install-recovery'] || !!opt['uninstall-recovery']) {
    const env = { PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin', HOME: os.homedir() };
    const node = Watch.stableNode(process.execPath), bin = Deploy.liveBin(fileURLToPath(import.meta.url));
    const rs = [];
    // Naming jobs by their own flag (--install-recovery --calendar-jobs) installs only those.
    const named = Object.values(Rec.AGENTS).filter((a) => a.args[0] === 'restart-copilot' && opt[a.args[1].slice(2)]);
    for (const a of named.length ? named : Object.values(Rec.AGENTS)) rs.push(opt['uninstall-recovery'] ? await Rec.uninstallAgent({ label: a.label }) : await Rec.installAgent({ label: a.label, program: [node, bin, ...a.args], env, every: a.every, minutes: a.minutes, interactive: a.interactive, logName: a.logName, dry: !!opt['dry-run'] }));
    const memory = opt['uninstall-recovery'] ? await Memory.stopWatching({ keepers: MEMORY_KEEPERS }) : null;
    if (memory) rs.push(memory);
    const retired = named.length ? [] : await Rec.retireAgents({ dry: !!opt['dry-run'] });
    // The Apple Account prompt after a coordinated reboot is filled by its own agent; it is part of the same setup.
    if (!opt['uninstall-recovery'] && opt.mac) { const r = await Apple.installAgent({ node, bin, mac: opt.mac, env, dry: !!opt['dry-run'] }); rs.push({ ...r, ok: r.ok, label: Apple.LABEL }); }
    if (!opt['uninstall-recovery'] && !named.length) rs.push(await Rec.installAgent({ ...Rec.KEEP_AWAKE, env: { PATH: '/usr/bin:/bin', HOME: os.homedir() }, dry: !!opt['dry-run'] }));
    if (json) emit({ agents: rs, retired }); else {
      for (const r of retired) say(r.dry_run ? `would unload and remove ${r.plist}: retired (the health watch is Shepherd's now)` : `retired ${r.label}: unloaded and removed ${r.plist}`);
      for (const r of rs) say(Rec.recoveryLine(r, { uninstall: !!opt['uninstall-recovery'] }));
    }
    return rs.every((r) => r.ok) ? 0 : 1;
  }
  const promptsPass = async (hold = false) => {
    try {
      if (!opts.dry_run) {
        let kvm = null;
        try { kvm = ownKvm(loadConfig()); } catch { /* an unreadable config also holds the actionable message, the only one that names the KVM */ }
        startPromptJob(stateDir, { kind: 'heartbeat', hold, kvm });
        return { action: 'pending', problems: [] };
      }
      const p = await Prompts.pass({ state: stateDir, hold, dryRun: opts.dry_run, deps: Prompts.realDeps({ state: stateDir }), tell: Rec.realTell({ state: stateDir, notice: null }), log: (l) => { if (!json) console.log(l); } });
      for (const why of p.problems) console.error(`housesitter: could not read the windows: ${why}`);
      return p;
    } catch (e) { console.error(`housesitter: could not check for prompts: ${e.message}`); return { action: 'error', why: e.message }; }
  };
  if (opt['calendar-jobs']) {
    // First, so that what the login left unstarted is started before anything is judged late. Its failure must not cost the schedule check.
    let login;
    try { login = await AfterBoot.pass({ state: stateDir, dryRun: opts.dry_run, deps: AfterBoot.realDeps({ loginStartedAt: Beat.loginStartedAt }), tell: Rec.realTell({ state: stateDir, notice: null }), log: (l) => { if (!json) console.log(l); } }); }
    catch (e) { login = { action: 'error', why: e.message }; console.error(`housesitter: could not check the login jobs: ${e.message}`); }
    if (!opts.dry_run) { sweepShots(); await agentsPass(); }
    // The heartbeat keeps the Copilot app open, so a Mac that does not want that has none, and this job looks for prompts there.
    const prompts = await Rec.agentLoaded(Rec.AGENTS.heartbeat.label) ? null : await promptsPass();
    const decisions = await CalendarJobs.checkCalendarJobs({ stateDir: path.join(stateDir, 'calendar-jobs'), dryRun: opts.dry_run });
    const tell = Rec.realTell({ state: stateDir });
    for (const d of decisions) {
      if (d.action !== 'kicked') continue;
      const when = d.fire_at ? ` for its missed ${Rec.hhmm(Date.parse(d.fire_at))} run` : ' for an overdue interval';
      const text = `Kickstarted ${d.label}${when}, inferred from stale run evidence; launchctl accepted the request but execution is not verified.`;
      Rec.recordIncident(stateDir, { at: d.at, kind: 'missed-job', evidence: text });
      await tell(text);
    }
    if (json) emit({ login, prompts, decisions }); else if (!opt.quiet || opts.dry_run) for (const d of decisions) say(`${d.label || d.file || 'calendar jobs'}: ${d.reason}`);
    return login.action === 'error' || decisions.some((d) => ['error', 'invalid', 'scan-error', 'kick-failed'].includes(d.action)) ? 1 : 0;
  }
  if (opt['disk-prune']) {
    // This host's own floor and rescue rule live in its config (`disk_prune`); --floor-gib wins, and a host without either keeps the defaults.
    const hostDisk = loadConfig().disk_prune || {};
    const floorGib = opt['floor-gib'] ?? hostDisk.floor_gib;
    const floor = floorGib == null ? undefined : Number(floorGib) * 1073741824;
    const t = { ...Disk.diskPruneSettings(hostDisk), ...(floor == null ? {} : { floor }) };
    const dd = Disk.realDiskDeps({ copilotHome: opt['copilot-home'] || undefined, state: stateDir, keepIgnored: !!hostDisk.keep_unsaved, ...Disk.repoRootsOf(hostDisk) }), progress = {};
    dd.hygiene = dd.hygieneDeps();
    const unguard = opts.dry_run ? () => {} : Disk.hangGuard({ progress, passLog: dd.passLog, exit: (c) => { console.error(`housesitter: disk-prune pass stuck in "${progress.phase ?? 'start'}"; recorded and ended`); process.exit(c); } });
    // What lanes left running: orphaned browsers and dev servers, and a Reins agent that has leaked while idle.
    const log = (l) => { if (!json && !opt.quiet) console.log(l); }, cfgLoad = () => loadConfig();
    const orphans = (await Reap.pass(opts, Reap.realReapDeps({ state: stateDir, cfgLoad }), log)).reaped;
    const reins = await Reins.pass(opts, Reins.realReinsDeps({ state: stateDir, cfgLoad }), log);
    let r;
    try { r = await Disk.pass({ ...opts, progress, force: !!opt.now, t }, dd, (l) => { if (!json && !opt.quiet) console.log(l); }); } finally { unguard(); }
    if (json) emit({ ...r, orphans, reins_restart: reins }); else if (!opt.quiet) say(`disk prune: ${r.action}${r.after != null ? ` (${Disk.gib(r.before)} -> ${Disk.gib(r.after)} free)` : ` (${Disk.gib(r.free)} free)`}${r.reclaimedBytes ? `; reclaimed ${Disk.gib(r.reclaimedBytes)}` : ''}`);
    // Someone decides from a preview, so one that couldn't finish must not look like a finished one. A real pass tries again by itself.
    const incomplete = opts.dry_run ? Disk.previewErrors(r) : [];
    if (incomplete.length) console.error(`housesitter: this preview is incomplete: ${incomplete.join('; ')}`);
    return incomplete.length ? 1 : 0;
  }
  if (opt['os-updates']) {
    const od = OsUp.realOsDeps({ copilotHome: opt['copilot-home'] || undefined, hackamore: opt.hackamore, state: stateDir, bin: Deploy.liveBin(fileURLToPath(import.meta.url)), mac: opt.mac || 'mini', listing: opt.listing ? path.resolve(opt.listing) : null });
    od.status = (o) => { fs.mkdirSync(stateDir, { recursive: true }); fs.writeFileSync(path.join(stateDir, 'status.json'), JSON.stringify(o)); };
    const w = (opt.window || '').match(/^(\d+)-(\d+)$/);
    const r = await OsUp.pass({ ...opts, force: !!opt.now, os: w ? { windowStart: Number(w[1]), windowEnd: Number(w[2]) } : {} }, od, (l) => { if (!json) console.log(l); });
    if (!opts.dry_run) await agentsPass();
    // After the macOS check, and never able to fail it. Also in --disk-prune, which a Mac may have switched off.
    if (!opts.dry_run) try { await Reins.pass({}, Reins.realReinsDeps({ state: stateDir, cfgLoad: () => loadConfig() }), (l) => { if (!json) console.log(l); }); } catch (e) { console.error(`housesitter: could not look after the Reins agent: ${e.message}`); }
    if (json) emit({ decision: r.decision, update: r.update || null, ok: r.report ? r.report.ok : null }); else if (!opt.quiet) say(OsUp.renderPass(r));
    return r.report && !r.report.ok ? 1 : 0;
  }
  if (opt.heartbeat) {
    const hd = Beat.realHeartbeatDeps({ copilotHome: opt['copilot-home'] || undefined, hackamore: opt.hackamore, state: stateDir, bin: Deploy.liveBin(fileURLToPath(import.meta.url)) });
    // First: an app that macOS paused looks frozen.
    // The check-in, where there is one, keeps the job: two that run different copies would go on replacing each other's.
    if (!opts.dry_run && !(await Rec.agentLoaded(CHECK_IN))) await keepMemoryWatch();
    const r = await Beat.pass(opts, hd, (l) => { if (!json) console.log(l); });
    if (!opts.dry_run) await agentsPass();
    // After the app's own check, and never able to fail it.
    await promptsPass(r.action === 'watching');
    if (json) emit(Beat.jsonPass(r)); else if (!opt.quiet) say(Beat.renderPass(r));
    return r.ok === false ? 1 : 0;
  }
  if (!!opt['install-plugin-updates'] || !!opt['uninstall-plugin-updates']) {
    const r = !!opt['uninstall-plugin-updates']
      ? await Plugins.uninstallPluginAgent({})
      : await Plugins.installPluginAgent({ node: Watch.stableNode(process.execPath), bin: Deploy.liveBin(fileURLToPath(import.meta.url)), env: { PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin', HOME: os.homedir() }, dry: !!opt['dry-run'] });
    if (json) { if (!(!r.ok && !r.dry_run)) emit(r); } else say(opt['uninstall-plugin-updates'] ? `removed ${r.plist}` : r.dry_run ? `would write ${r.plist} and load it:\n${r.text}` : r.held ? Rec.recoveryLine(r) : r.ok ? `installed ${r.plist} and loaded it (${Plugins.PLUGIN_LABEL}); every ${Plugins.EVERY_SEC / 60} min it checks for a newer release of a plugin the app has loaded and tells the agent once; it restarts nothing. Decisions: ${path.join(stateDir, 'plugin-updates.log')}` : `✗ launchctl would not load it: ${r.error}`);
    if (!r.ok && !r.dry_run) throw new Refusal('action-failed', `launchctl would not load it: ${r.error}`);
    return 0;
  }
  if (opt['plugin-updates']) {
    const pd = Plugins.realPluginDeps({ copilotHome: opt['copilot-home'] || undefined, state: stateDir });
    const r = await Plugins.pass({ ...opts, defer_until: opt['defer-until'] }, pd, !!opt.quiet || json || opts.dry_run ? () => {} : (l) => console.log(l));
    if (json) emit(r); else if (opts.dry_run) say(Plugins.renderPass(r));
    if (opt['defer-until'] && r.decision.action !== 'defer') return 1; // nothing was deferred, and the reason was printed
    return r.decision.action === 'tell' && !r.told && !opts.dry_run ? 1 : 0;
  }
  if (opt['install-keeper']) {
    const d = Copilot.realDeps({ copilotHome: opt['copilot-home'] || undefined, state: stateDir });
    const before = async () => { const g = await Copilot.appGeneration(opts, d).catch(() => ({})); if (g.key) d.generation.set(g.key, 'install-keeper'); };
    const r = await Copilot.installKeeper({ node: Watch.stableNode(process.execPath), bin: Deploy.liveBin(fileURLToPath(import.meta.url)), env: { PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin', HOME: os.homedir() }, dry: !!opt['dry-run'], before });
    if (json) { if (!(!r.ok && !r.dry_run)) emit(r); } else say(r.dry_run ? `would write ${r.plist} and load it:\n${r.text}` : r.held ? Rec.recoveryLine(r) : r.ok ? `installed ${r.plist} and loaded it (${Copilot.KEEPER_LABEL}); it resumes sessions after every app start from now on (the app that is up now is not resumed). Log: ${r.log}` : `✗ launchctl would not load it: ${r.error}`);
    if (!r.ok && !r.dry_run) throw new Refusal('action-failed', `launchctl would not load it: ${r.error}`);
    return 0;
  }
  if (opt['resume-only']) {
    const out = (m) => console.log(`${new Date().toISOString()} copilot-resume: ${m}`);
    const deps0 = Copilot.realDeps({ copilotHome: opt['copilot-home'] || undefined, state: stateDir, warn: json ? console.error : out });
    deps0.tell = Rec.realTell({ state: stateDir });
    if (app === Copilot.DEFAULT_APP) deps0.restartSnapshot = RestartGuards.realGuardDeps({ app: deps0 }).state;
    if (opt.watch) { await Copilot.watch(opts, deps0, out); return 0; }
    const r = await Copilot.resumeOnly(opts, deps0, json ? () => {} : out);
    if (json) emit(r); else if (r.dry_run) say(`DRY RUN: ${Copilot.renderCandidates(r.resume)}`);
    return r.ok ? 0 : 1;
  }
  const deps = Copilot.realDeps({ copilotHome: opt['copilot-home'] || undefined, hackamore: opt.hackamore, state: stateDir });
  deps.tell = Rec.realTell({ state: stateDir });
  if (app === Copilot.DEFAULT_APP) deps.restartSnapshot = RestartGuards.realGuardDeps({ app: deps }).state;
  // After the real app is back, make sure Agency Hub still tracks its sessions (a rehearsal on another app leaves Hub alone).
  if (!opt.app) deps.steering = async () => {
    const r = await Steer.pass({ repair: true, sessions: false, immediate: true }, Steer.realSteerDeps({ copilotHome: opt['copilot-home'] || undefined, state: stateDir }));
    return { ok: r.bad.length === 0, why: r.bad.map((b) => b.code).join(', '), repaired: r.repaired };
  };
  if (opt['dry-run']) {
    const p = await Copilot.plan(opts, deps).catch((e) => {
      // No app database here, so no sessions to plan for: say so, and exit 0 as a preview does.
      if (/database|no app called/.test(e.message)) return { no_database: e.message.split('. Fix:')[0] };
      throw e;
    });
    if (p.no_database) {
      const line = `restart-copilot: dry run; nothing was done. ${p.no_database}, so there are no sessions to plan for. Without --dry-run this would restart the app and resume the sessions it was working on, which the people using those sessions see.`;
      if (json) emit({ ok: true, dry_run: true, nothing_done: true, message: line }); else console.log(line);
      return 0;
    }
    if (json) emit({ dry_run: true, ...p }); else say(Copilot.render({ dry_run: true, ...p }));
    return p.quit.method === 'unavailable' ? 1 : 0;
  }
  const busy = Copilot.runInProgress(stateDir);
  if (busy) throw new Refusal('action-unavailable', `a restart is already running (step "${busy.step}", started ${busy.started}); read it with housesitter restart-copilot --status, and start another when it has finished`);
  if (opt.detach) {
    const keep = Object.entries(opt).flatMap(([k, v]) => (['detach', 'hackamore', 'json'].includes(k) || v === false || v == null ? [] : v === true ? [`--${k}`] : [v].flat().flatMap((x) => [`--${k}`, String(x)])));
    const hk = deps.hackamore ? ['--hackamore', JSON.stringify(deps.hackamore)] : [];
    const r = await Copilot.detach({ node: Watch.stableNode(process.execPath), bin: Deploy.liveBin(fileURLToPath(import.meta.url)), args: ['restart-copilot', ...keep, ...hk], env: { PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin', HOME: os.homedir() } });
    if (json) { if (!(!r.ok && !r.dry_run)) emit(r); } else say(r.ok ? `started as a launchd job (${Copilot.LABEL}); it does not depend on this session. Log: ${r.log}\nRead the result with: housesitter restart-copilot --status` : `✗ launchctl would not start it: ${r.error}`);
    if (!r.ok && !r.dry_run) throw new Refusal('action-failed', `launchctl would not load it: ${r.error}`);
    return 0;
  }
  fs.mkdirSync(stateDir, { recursive: true });
  const log = (m) => say(`${new Date().toISOString()} restart-copilot: ${m}`);
  // A stopped job leaves a record saying so, never a status stuck on "running".
  const run = {};
  const stop = (sig) => () => { Copilot.stopped({ sig, run, opts, deps, log }).finally(() => process.exit(1)); };
  for (const sig of ['SIGTERM', 'SIGINT']) process.once(sig, stop(sig));
  const report = await Copilot.restart(opts, deps, log, run);
  deps.lastWrite(report);
  if (json) emit(report);
  return report.ok ? 0 : 1;
}

// `housesitter controller add <mac> <host>`: see src/controller.mjs. With --receive this is <host>'s half, its input on stdin.
async function controllerAdd(mac, host) {
  need(mac && host, 'housesitter controller add <mac> <host> [--dry-run] [--json]  (run on a Mac that administers <mac>\'s KVM)');
  if (/^-|\s/.test(host)) throw new Refusal('input-invalid', `"${host}" is not a host ssh can name: give it as \`ssh <host>\` reaches it`);
  if (opt.receive) {
    if (process.stdin.isTTY) throw new Refusal('input-invalid', `--receive is the other Mac's half, run over SSH. On a Mac that administers ${mac}'s KVM, run: housesitter controller add ${mac} ${host}`);
    const { entry, knownHosts, controllers, peerKey } = JSON.parse((await new Promise((res) => { let b = ''; process.stdin.on('data', (d) => { b += d; }); process.stdin.on('end', () => res(b)); })) || '{}');
    const r = Controller.receive({ name: mac, entry, knownHosts, controllers, dryRun: !!opt['dry-run'], cfg: loadConfig(), save: (fn) => updateMac(mac, fn), keygen: Controller.keygen(spawnSync) });
    if (peerKey && !opt['dry-run']) r.peer = await pushPeerTrust({ configFile: configPath(), deps: { ssh: sitterSsh(macConfig(mac)) } }, { keyOnly: true });
    if (json) emit(r); else say(`${r.here}: ${r.filled.length ? `filled ${r.filled.join(', ')}` : 'entry complete'}; ${r.known_hosts} host key line(s) added; root key ${r.key}`);
    return 0;
  }
  const entry = loadConfig().macs?.[mac];
  const m = macConfig(mac);
  const kh = knownHostsPath(mac);
  const x = {
    name: mac, host, mac: m, entry, dryRun: !!opt['dry-run'], say,
    deps: {
      store: secretStore(), here: Controller.hereName(), knownHosts: fs.existsSync(kh) ? fs.readFileSync(kh, 'utf8') : '', saveMac: (fn) => updateMac(mac, fn), kvm: sitterSsh(m),
      host: async (c, input) => { const r = spawnSync('/usr/bin/ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', host, c], { encoding: 'utf8', input: input ?? '', timeout: 180000 }); return { status: r.status ?? 255, stdout: r.stdout || '', stderr: r.stderr || r.error?.message || '' }; },
    },
  };
  say(`making ${host} a controller of ${mac}'s KVM${x.dryRun ? ' (dry run: no password sent, nothing changes)' : ''}\n`);
  const results = await adopt(x, Controller.steps());
  const ok = results.every((r) => r.ok);
  if (json) emit({ name: mac, host, dry_run: x.dryRun, ok, ...(ok ? {} : { code: 'action-failed' }), results });
  return ok ? 0 : 1;
}

// `housesitter controller backup <mac>`: see src/kvm-vault.mjs.
async function controllerBackup(name) {
  need(name, 'housesitter controller backup <mac> [--agent <agent>] [--dry-run] [--json]');
  const mac = macConfig(name);
  const r = await KvmVault.backup({ name, entry: loadConfig().macs[name], vault: KvmVault.realVault({ only: opt.agent || null }), store: secretStore(), kvm: sshRunner(name, kvmHost(mac), { check: true }), login: (password) => Access.tryLogin({ ...mac.kvm, password }), dryRun: !!opt['dry-run'] });
  if (json) emit(r);
  else say(r.dry_run ? `would ${r.replaces ? 'replace' : 'create'} ${r.item} in ${r.agent}'s vault: ${r.kept.join(', ')}` : `✓ ${r.replaced ? 'replaced' : 'created'} ${r.item} in ${r.agent}'s vault, and read it back: ${r.kept.join(', ')}`);
  if (r.shared_differs && !json) say(`! the login shared with ${r.agent}, ${r.item}, holds a different root key or password, and every Mac reads it first. Update it in Bitwarden, or remove it`);
  return 0;
}

function sshWhy(r, what) { return `${what}: ${String(r.stderr || r.stdout).trim() || 'the KVM did not answer over SSH'}. Check that the KVM is reachable (housesitter doctor <mac>).`; }
function need(n, usage) { if (!n) throw new Refusal('input-invalid', `usage: ${usage}`); }

async function main() {
  if (argv.includes('--version')) { console.log(VERSION); return 0; }
  // Help, `help --json`, and an unknown command are the kit's (src/cli-table.mjs); every command word runs below.
  if (!isCommand(argv)) {
    return runHelp(argv, kitIo);
  }
  // `housesitter peer flush` with no Mac names the config's only Mac: the call is completed before the kit checks it,
  // so a name that is given is still checked like any other.
  if (argv[0] === 'peer' && argv[1] === 'flush') {
    const said = async (a) => { let t = ''; const io = { write: (x) => { t += x; return true; } }; return (await refusalOf(a, { stdout: io, stderr: io })) ? t : null; };
    const only = Object.keys(loadConfig().macs || {});
    if (only.length === 1 && /needs <mac>/.test((await said(argv)) || '')) argv.splice(2, 0, only[0]);
  }
  // The kit checks the call first: its words, its flags, and the --why an acting command needs.
  const refused = await refusalOf(argv, kitIo);
  if (refused) { await new Promise((done) => process.stdout.write('', done)); return refused.exit; }
  const call = parseCall(argv);
  opt = call.input;
  json = call.json;
  const words = call.command.name.split(' ');
  if (opt['defer-until'] != null && (!opt['plugin-updates'] || Object.keys(opt).some((k) => !['plugin-updates', 'defer-until', 'dry-run', 'json', 'quiet', 'why'].includes(k)))) {
    throw new Refusal('input-invalid', 'Nothing was deferred. Use housesitter restart-copilot --plugin-updates --defer-until <ISO time with zone> without other restart options.');
  }
  if (call.command.name === 'laptop-arrival' && opt.status && (opt.install || opt.uninstall)) {
    throw new Refusal('input-invalid', 'laptop-arrival: --status cannot be combined with --install or --uninstall; nothing was changed.');
  }
  if (call.command.name === 'fleet run' && opt.status && opt.serve) {
    throw new Refusal('input-invalid', 'fleet run: --status cannot be combined with --serve; nothing was sent or run.');
  }
  if (opt['dry-run'] && ((call.command.name === 'laptop-arrival' && opt.uninstall)
    || (call.command.name === 'restart-copilot' && (opt.cancel || opt['uninstall-recovery'] || opt['uninstall-plugin-updates'])))) {
    throw new Refusal('input-invalid', `${call.command.name}: --dry-run cannot preview this removal or cancellation; nothing was changed.`);
  }
  if (needsWhy(call)) throw new Refusal('needs-why', `${call.command.name}: this action needs --why explaining who asked and what they said.`);
  if (opt.mac && words[0] !== 'laptop-arrival') opt.mac = macName(opt.mac);
  [cmd, name, ...rest] = [...words, ...(call.command.args ?? []).flatMap((a) => (opt[a.name] == null ? [] : [opt[a.name]]))];
  if (cmd === 'do' && !opt['dry-run']) {
    const R = await reinsLayer();
    if (R.actionEffect(rest[0]) !== 'private' && (typeof opt.why !== 'string' || !opt.why.trim())) {
      throw new Refusal('needs-why', 'do: this action needs --why explaining who asked and what they said.');
    }
  }
  if (cmd === 'version') { if (json) emit({ version: VERSION }); else console.log(VERSION); return 0; }
  const previewed = cmd === 'deploy' && name ? null : previewOf(argv);
  if (previewed) {
    if (json) emit({ ok: true, dry_run: true, nothing_done: true, message: previewed }); else console.log(previewed);
    return 0;
  }

  if (cmd === 'demo' && name !== 'night') {
    const steps = replay();
    if (json) { emit({ replay: '2026-11-08', steps: steps.map(({ lum, glimpse, ...s }) => s) }); return 0; }
    const blocks = renderEvening(steps, { color: useColor() });
    const slow = process.stdout.isTTY && !opt.fast;
    for (const b of blocks) { console.log(b.join('\n')); if (slow) await new Promise((r) => setTimeout(r, 1400)); }
    return 0;
  }

  if (cmd === 'demo') {
    const r = await night();
    if (json) emit({ rehearsal: true, lines: r.lines, incidents: r.incidents }); else console.log(render(r, { color: useColor() }));
    return 0;
  }

  if (cmd === 'fleet' && name === 'run') return fleetRun();

  if (cmd === 'fleet' && name === 'check-in') return fleetCheckIn(opt, json);


  if (cmd === 'fleet') {
    let beats;
    try {
      beats = opt.from ? Fleet.beatsFromGist(JSON.parse(fs.readFileSync(path.resolve(opt.from), 'utf8'))) : await Fleet.readFleet();
    } catch (e) {
      const limited = rateLimitAdvice(e);
      throw new Refusal('action-failed', limited ? `could not read the fleet's health records: ${limited}, or read a saved copy with housesitter fleet --from <gist.json>` : `could not read the fleet's health records: ${e.message}. Check that gh is signed in (gh auth status) and HOUSESITTER_FLEET_GIST names the gist, or read a saved copy with housesitter fleet --from <gist.json>`);
    }
    const num = (f) => (opt[f] == null ? undefined : Number(opt[f]));
    const rows = Fleet.fleetRows(beats, { staleMin: num('stale-min'), diskFloorGb: num('disk-floor-gb'), alwaysOn: opt['always-on'] ? opt['always-on'].split(',') : [] });
    if (json) emit({ rows }); else console.log(Fleet.renderFleet(rows).join('\n'));
    return rows.every((r) => r.healthy) ? 0 : 1;
  }

  if (cmd === 'tailnet-policy') {
    const policy = fs.readFileSync(path.join(ROOT, 'docs', 'tailnet-policy.hujson'), 'utf8');
    if (json) emit({ policy }); else console.log(policy);
    return 0;
  }

  if (cmd === 'look' && opt.picture) {
    // What the sitter would make of a saved picture: the same code as on the KVM, run here (needs python3 and ffmpeg).
    const r = spawnSync('python3', [path.join(ROOT, 'device', 'sitter.py'), 'look', '--from', path.resolve(opt.picture)], { encoding: 'utf8', env: { ...process.env, HOUSESITTER_HOME: opt.home || path.join(path.dirname(configPath()), 'look') } });
    if (r.status !== 0) { say(`✗ ${String(r.stderr || '').trim() || 'python3 or ffmpeg missing?'}`); return 1; }
    return showLook(JSON.parse(r.stdout));
  }

  if (cmd === 'doctor' && !name) {
    const cfg = loadConfig();
    const store = secretStore();
    const lines = [`node ${process.version}${Number(process.versions.node.split('.')[0]) >= 20 ? ' ✓' : ' ✗ (needs 20+)'}`, `config ${configPath()}${fs.existsSync(configPath()) ? '' : ' (none yet: housesitter adopt makes it)'}`];
    for (const [n, m] of Object.entries(cfg.macs || {})) {
      const refs = [['KVM admin password', m.kvm?.admin_password], ['Mac password', m.mac_password], ['outbox token', m.outbox?.token]].filter(([, r]) => r);
      lines.push(`${n}: ${m.kvm?.endpoints?.length || 0} endpoint(s)${m.kvm?.tls_sha256 ? ', pinned' : ', NOT pinned'}; ${refs.map(([l, r]) => `${l} ${store.has(r) ? '✓' : '✗'}`).join(', ') || 'no secrets referenced'}; power ${m.power?.kind || 'none'}; notify ${m.notify?.kind || 'none'}`);
    }
    const broken = Deploy.brokenReleases();
    lines.push(...broken);
    let unreachable = 0;
    for (const h of Array.isArray(cfg.agent_hosts) ? cfg.agent_hosts : []) {
      const r = spawnSync('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', String(h), 'true'], { encoding: 'utf8' });
      if (r.status === 0) lines.push(`agent host ${h}: ssh ✓`);
      else { unreachable++; lines.push(`agent host ${h}: ssh ✗ (${String(r.stderr || r.error?.message || `exit ${r.status}`).trim().split('\n').pop().slice(0, 140)}). Fix: turn on Tailscale SSH there, or install this Mac's agent key and add a ${h} host alias to ~/.ssh/config`); }
    }
    const cleaner = await doctorCleaner();
    if (cleaner) lines.push(...cleaner.lines);
    const shepherd = await shepherdJob();
    lines.push(...doctorShepherd(shepherd));
    if (json) emit({ lines, ...(cleaner ? { disk_cleaner: cleaner.state } : {}), ...(shepherd ? { shepherd: shepherd.state } : {}) }); else console.log(lines.join('\n'));
    return unreachable || broken.length ? 1 : 0;
  }

  if (cmd === 'adopt') {
    need(name, 'housesitter adopt <mac> [--address <ip>] [--notify ntfy|<url>] [--watched-by <url>] [--outbox] [--this-mac] [--dry-run] [--fake]');
    const fake = opt.fake ? fakeDeps({ apiClosed: !opt['api-open'] }) : null;
    const store = secretStore();
    const cfg = fake ? { macs: {} } : loadConfig();
    const mac = Object.hasOwn(cfg.macs, name) ? macConfig(name, cfg) : { name, kvm: { endpoints: [] } };
    const x = {
      name, mac, macs: cfg.macs, refs: { ...defaultRefs(name), ...(mac.kvm?.admin_password ? { admin: mac.kvm.admin_password } : {}) }, address: opt.address || null,
      dryRun: !!opt['dry-run'], outbox: !!opt.outbox, notify: opt.notify, email: opt.email, watchedBy: opt['watched-by'], heartbeat: opt.heartbeat, location: opt.location, expectFingerprint: opt.fingerprint, macIfconfig: opt['this-mac'] ? hostIfconfig() : '', say,
      goodName: opt['this-mac'] && !fake ? () => cfg.fleet?.name || CheckIn.goodName(mac.about?.agent || cfg.fleet?.agent) : null,
      deps: fake ? fake.deps : { ...realDeps(name, { secrets: store, saveMac: (fn) => updateMac(name, fn) }), tell: Rec.realTell({ state: Copilot.stateDir() }) }, configFile: configPath(),
    };
    if (fake) x.mac = { name, kvm: { endpoints: [] }, user_names: ['Ada'] };
    say(`${fake ? 'REHEARSAL (a pretend KVM; nothing leaves this computer): ' : ''}adopting the KVM for ${name}${x.dryRun ? ' (dry run: nothing changes)' : ''}\n`);
    const results = await adopt(x);
    // Run on the Mac itself, adopt also puts it on the fleet page, under the name its KVM gives it.
    if (opt['this-mac'] && !fake && !x.dryRun && results.every((r) => r.ok || r.decision || r.id === 'plugin')) {
      const about = x.about || mac.about || {};
      try { await fleetCheckIn({ install: true, quiet: true, as: about.name || name, kind: about.kind, agent: about.agent }, false, () => store.get(mac.mac_password || x.refs.mac)); } catch (e) { say(`○ not on the fleet page yet: ${e.message}`); }
    }
    if (json) emit({ name, fake: Boolean(fake), results });
    return results.some((r) => !r.ok && !r.decision) ? 1 : 0;
  }

  if (cmd === 'controller') return name === 'backup' ? controllerBackup(rest[0]) : controllerAdd(rest[0], rest[1]);

  if (cmd === 'secret') {
    const which = rest[0];
    need(name && which, 'housesitter secret <mac> <mac-password|kvm-admin|outbox-token|ntfy-token|apple-account|<name>> [--kvm] [--fake]  (reads the value from stdin; with --kvm and nothing on stdin, seals the Keychain\'s copy on the KVM)');
    let m = {};
    try { m = macConfig(name); } catch { /* new */ }
    let target;
    try { target = Secrets.secretTarget(name, which, m); } catch (e) { throw new Refusal(e.code, e.message); }
    const fake = opt.fake ? Secrets.fakeSecretDeps() : null;
    const kvmOnly = target.kind === 'kvm-only';
    if (kvmOnly && !opt.kvm) throw new Refusal('input-invalid', `only the KVM keeps the second login's password: housesitter secret ${name} ${which} --kvm`);
    let store = kvmOnly ? null : fake ? fake.store : secretStore();
    if (fake) say('REHEARSAL (a pretend Keychain and KVM; nothing leaves this computer)');
    if (process.stdin.isTTY) { process.stderr.write(`${which} for ${name} (input hidden)${opt.kvm && !kvmOnly ? ', or Return alone to send the Keychain\'s copy' : ''}, then Return: `); spawnStty('-echo'); }
    const raw = await new Promise((res) => { let b = ''; process.stdin.on('data', (d) => { b += d; if (process.stdin.isTTY && b.includes('\n')) { process.stdin.pause(); res(b); } }); process.stdin.on('end', () => res(b)); });
    if (process.stdin.isTTY) { spawnStty('echo'); process.stderr.write('\n'); }
    const value = raw.replace(/\r?\n$/, '');
    if (kvmOnly) store = { get: () => value };
    if (!value && (!opt.kvm || kvmOnly)) throw new Refusal('input-invalid', `nothing on stdin: type ${which} for ${name}, then Return (it is never echoed)`);
    if (value && !kvmOnly) {
      store.set(target.ref, value);
      if (!fake) {
        updateMac(name, (c) => { if (which === 'mac-password') c.mac_password = target.ref; if (which === 'kvm-admin') { c.kvm = c.kvm || {}; c.kvm.admin_password = target.ref; } if (which === 'outbox-token' && c.outbox) c.outbox.token = target.ref; if (which === 'ntfy-token' && c.notify) c.notify.token = target.ref; if (which === 'apple-account') c.apple_account = target.ref; });
        if (which === 'apple-account') { const r = Apple.installRule(name); say(`hackamore may now type it only into Setup Assistant's iCloud password pane (${r.file}${r.changed ? '' : ', already set'})`); }
      }
      say(`stored at ${target.ref}${!opt.kvm && (which === 'mac-password' || which === 'ntfy-token') ? `; run housesitter adopt ${name} to put it on the sitter` : ''}${!opt.kvm && target.kind === 'named' ? `; add --kvm to seal it on the KVM, where the sitter can type it (type_secret)` : ''}`);
    }
    if (opt.kvm) {
      let receipt;
      const mac = fake ? { name } : macConfig(name);
      try { receipt = await Secrets.sealOnKvm({ name, which, target, store, ssh: fake ? fake.ssh : pinnedSsh(mac), onSitter: (a) => onSitter(mac, a) }); } catch (e) { throw e.code ? new Refusal(e.code, e.message) : e; }
      say(`sealed on ${name}'s KVM as ${receipt.stored} (bound to its ${receipt.bound_to === 'hardware' ? 'hardware ids' : receipt.bound_to})${receipt.unchanged ? '; unchanged' : ''}${target.kvmName === 'mac' && !receipt.unchanged ? '; a new Mac password starts unverified: housesitter unlock ' + name + ' --trial --why "<who asked>"' : ''}`);
      if (json) emit({ name, secret: which, ref: target.ref, kvm: receipt.stored, fake: Boolean(fake) });
    }
    return 0;
  }

  if (cmd === 'deploy') {
    need(name, 'housesitter deploy <housesitter|shepherd> [--ref <tag|branch|sha>] [--clone <dir>] [--allow-downgrade] [--install | --uninstall] [--dry-run] [--json] --why "<who asked, and what they said>"');
    if (opt.install || opt.uninstall) {
      if (!Object.hasOwn(Deploy.TARGETS, name)) throw new Refusal('input-invalid', `deploy takes housesitter or shepherd, not ${name}`);
      if (opt.ref || opt['allow-downgrade']) throw new Refusal('input-invalid', 'deploy --install follows the newest release: it takes no --ref or --allow-downgrade');
      const label = Deploy.updaterLabel(name), dry = !!opt['dry-run'];
      const bin = path.join(Deploy.currentLink('housesitter'), Deploy.TARGETS.housesitter.bin);
      // From a clone, the first update would rewrite and stop the very job that runs it.
      if (opt.install && !fs.existsSync(bin)) throw new Refusal('input-invalid', 'deploy --install runs the live housesitter release, and there is none yet: housesitter deploy housesitter');
      const { node, updater } = updaterFor(name, opt.clone);
      const r = opt.uninstall ? (dry ? { ok: true, dry_run: true, label, plist: Rec.agentPath(label) } : await Rec.uninstallAgent({ label }))
        : name === 'shepherd' ? await installShepherd({ node, updater, why: opt.why, clone: opt.clone, dry }) : await Rec.installAgent({ ...updater, dry });
      if (!r.ok) throw new Refusal('action-failed', `launchctl would not load ${r.label ?? label}: ${r.error}`);
      if (json) emit(r); else if (name === 'shepherd' && opt.install) for (const l of shepherdInstalled(r)) say(l); else say(r.skipped || (r.dry_run ? `would ${opt.uninstall ? 'unload and remove' : 'write and load'} ${r.plist}` : opt.uninstall ? `removed ${r.plist}` : `installed ${r.plist} and loaded it: ${name} follows its newest release, looked for every hour`));
      if (!json && opt.install) {
        const told = await Promise.all([Rec.AGENTS.heartbeat, Rec.AGENTS.os, Rec.AGENTS.calendar].map((a) => Rec.agentLoaded(a.label)));
        if (!told.some(Boolean)) say('  Nothing on this Mac tells its agent when an update fails. To add that: housesitter restart-copilot --install-recovery --calendar-jobs');
      }
      return 0;
    }
    const r = await Deploy.deploy({ name, ref: opt.ref, clone: opt.clone, why: opt.why, dry: !!opt['dry-run'], allowDowngrade: !!opt['allow-downgrade'] });
    if (name === 'housesitter' && launchdJob === Deploy.updaterLabel(name)) updateKvmsFromLive();
    if (opt.quiet && r.failed === 'downgrade') return 0; // someone put a newer build here than the newest release
    if (!r.ok) { if (!json) say(Deploy.renderDeploy(r)); throw new Refusal('action-failed', Deploy.deployFailure(r), { result: r }); }
    if (json) emit(r); else if (!opt.quiet || !r.already_live || r.jobs.some((j) => j.action === 'ran-with-warning') || r.steps.some((s) => s.step === 'config' && !s.ok)) say(Deploy.renderDeploy(r));
    return 0;
  }
  if (cmd === 'apple-account') return appleAccount();
  if (cmd === 'peer' && ['flush', 'watch'].includes(name)) macConfig(rest[0]); // a wrong name never acts for another Mac
  if (cmd === 'peer') return peerCmd();
  if (cmd === 'restart-copilot') return restartCopilot();
  if (cmd === 'close-prompt') {
    need(name && rest[0], 'housesitter close-prompt <id> <read> --why "<who asked, and what they said>", both from restart-copilot --status --json');
    const dry = !!opt['dry-run'];
    const r = await Prompts.closePrompt({ id: name, mark: rest[0], dry }, Prompts.realDeps({ state: Copilot.stateDir() }));
    if (dry) {
      const message = `close-prompt: dry run; nothing was done. ${r.ok ? `Without --dry-run this presses the box's only button, ${r.would_press}, and anyone at this Mac's screen sees it close.` : `Without --dry-run this is refused, and nobody sees anything: ${r.why}.`}`;
      if (json) emit({ ok: true, dry_run: true, nothing_done: true, ...(r.ok ? { would_press: r.would_press } : { would_refuse: r.why }), message }); else say(message);
      return 0;
    }
    ScreenClear.recordAction(os.hostname(), 'close-prompt', { id: name, why: opt.why, ...(r.ok ? {} : { failed: r.why }) });
    if (!r.ok) throw new Refusal('action-failed', `${r.unsure ? 'the prompt may still be open' : 'the prompt was not closed'}: ${r.why}. To see what is on the screen now: housesitter restart-copilot --status --json`);
    if (json) emit(r); else say('closed: it is gone from the screen');
    return 0;
  }
  if (cmd === 'steer') return steerCmd();
  if (cmd === 'hold') return holdCmd();
  if (cmd === 'push-line') return pushLineCmd();
  if (cmd === 'build-sweep') return buildSweepCmd();
  // The returning Mac is the `peer` in laptop-arrival.json; it has no KVM, so config.json need not list it.
  if (cmd === 'laptop-arrival') return laptopArrival();
  if (cmd === 'update-kvm') {
    if (process.env.HOUSESITTER_JOB === 'deploy') await addShepherd();
    return updateKvms();
  }
  if (cmd === 'strand') return addStrand();

  need(name, `housesitter ${cmd} <mac>`);
  // A Mac that lacks the KVM's keys gets them from the agent vault first. Said on stderr, so --json stays one object.
  // `revive` waits for that only when this Mac has no other way to the sitter.
  const vaultOf = KvmVault.realVault();
  let restored = null;
  const had = loadConfig().macs?.[name];
  if ((cmd === 'doctor' && !opt.local) || (cmd === 'revive' && !had?.outbox && !(kvmHost(had || {}) && fs.existsSync(sshKeyPath(name))))) {
    try {
      const r = await KvmVault.restore({ name, cfg: loadConfig(), save: (fn) => updateMac(name, fn), store: secretStore(), vault: vaultOf });
      restored = r;
      if (r.restored.length) console.error(`restored from ${r.from}: ${r.restored.join(', ')}`);
      if (r.why) console.error(r.restored.length ? r.why : `this Mac still lacks some of what reaches ${name}'s KVM (${r.why}). On a Mac that has it: housesitter controller add ${name} <this Mac>`);
    } catch (e) { console.error(`could not restore ${name}'s KVM keys from the vault: ${e.message}`); }
  }
  const mac = macConfig(name);

  if (cmd === 'watch-kvm') return watchKvm(mac);
  if (cmd === 'set-up') return setUpCmd(mac);

  if (cmd === 'status' || cmd === 'doctor') {
    const [kvm, sit] = await Promise.all([kvmLook(mac).catch((e) => ({ error: e.message })), readSitterStatus(mac)]);
    // Both also say who can get into the KVM right now, each way tried (src/kvm-access.mjs).
    const root = fs.existsSync(sshKeyPath(name)) ? sshRunner(name, kvmHost(mac), { check: true }) : null;
    const shell = root ? await root('true') : { status: 255, stderr: 'no root key here' };
    const plugin = await readKvmPlugin(shell.status === 0 ? root : null);
    const reports = await readKvmReports(shell.status === 0 ? root : null);
    const sitter = await KvmUpdate.readKvmSitter(shell.status === 0 && !mac.kvm?.sitter_home ? root : null, sit.status);
    const admin = adminFacts({ name, mac, shell: shell.status === 0, has: (r) => secretStore().look(r), exists: (f) => fs.existsSync(f), here: Controller.hereName(), keyPath: sshKeyPath(name), signer: PeerSign.loadKey(path.dirname(configPath()))?.kid ?? null });
    const access = await Access.kvmAccess({ name, mac, mine: Access.here({ facts: admin, shell, kvmError: kvm.error }), local: Boolean(opt.local), vaultOf });
    const peers = opt.local ? null : await CheckIn.watchingKvms(targetKvm(mac, sit));
    const now = Date.now();
    const local = localChecks({ mac, cfg: loadConfig(), here: admin.here, sit, now });
    const alerts = alertFacts({ mac, sit, local, peers, now });
    const startup = startupFacts(sit.status, local.automatic);
    const signing = opt.local ? null : signingFacts(mac, sit, access, now);
    const signingExit = cmd === 'doctor' && (signingBlocked(signing) || reportsBlocked(reports)) ? 3 : 0;
    if (json) {
      emit({ name, kvm, sitter: sit.status, sitter_via: sit.via, ...(sit.reading ? { sitter_read: sit.reading } : {}), access: access.map(({ self, ...h }) => h), signing, kvm_plugin: plugin, kvm_sitter: sitter, kvm_reports: reports, kvm_alerts: alerts, startup,
        ...(restored?.restored.length ? { restored: restored.restored, restored_from: restored.from } : {}), ...(cmd === 'doctor' ? { admin } : {}) });
      return signingExit;
    }
    if (opt.plain) {
      console.log(kvm.error ? `KVM: not reached (${kvm.error})` : `KVM via ${kvm.via}: ${kvm.model || 'kvmd'}; video ${kvm.video.online ? `on, ${kvm.video.resolution}` : 'no signal'}; keyboard ${kvm.hid.keyboard_online ? 'online' : 'offline'}`);
      console.log(sit.status ? `${describeStatus(name, sit.status)}\n  via ${sit.via}` : `sitter: ${sit.reading.state === 'unconfigured' ? 'not configured' : 'current state unknown'}${sit.errors.length ? ` (${sit.errors.join('; ')})` : ''}. Next: ${sit.reading.next}`);
      console.log(`KVM access: ${accessLine(access)}`);
      if (signing) {
        const { text, fix } = signingItem(name, signing);
        console.log(`KVM access: ${text}${fix ? `. ${fix.cmd} (${fix.why})` : ''}`);
      }
      console.log(KvmUpdate.sitterItem(sitter, name).text);
      console.log(pluginItem(plugin, name).text);
      const recipient = reportsItem(reports, name);
      if (recipient) console.log(recipient.text);
      for (const item of kvmAlertItems(alerts, now)) console.log(`KVM alerts: ${item.text}`);
      if (alerts.install) console.log(`On this Mac: housesitter watch-kvm ${name} --install`);
      return signingExit;
    }
    // This Mac's outbox token, as GitHub sees it now: one read of the status gist.
    const gh = mac.outbox?.gist ? O.gistClient({ token: () => (mac.outbox.token && secretStore().get(mac.outbox.token)) || O.ghCliToken() }) : null;
    if (gh) await gh.get(mac.outbox.gist).catch(() => {});
    const model = buildDoctor({ name, mac, kvm, sit, access, signing, plugin, sitter, reports, outboxToken: gh?.seen, alerts, startup, now });
    console.log(renderDoctor(model, { color: useColor(), hidePicture: !!opt.private }));
    return cmd === 'doctor' && (kvm.error || !sit.status || model.adminBlocked || model.agentBlocked || reportsBlocked(reports)) ? 3 : 0;
  }

  if (cmd === 'look') {
    const r = await observeScreen(sitterClient(mac).op, name);
    const shot = passivePicture(r, mac.name);
    if (r.older) return showLook({ reads_as: 'unknown', from: 'kvm', older_sitter: true, picture: saveShot(name, shot.image), frame: shot.frame });
    if (!r.result?.observation) throw new Refusal('action-failed', 'look: the sitter returned no fresh observation; check video and try again');
    return showLook({ ...r.result.observation, frame: r.result.frame });
  }

  if (cmd === 'proof') return proof(mac);

  if (cmd === 'forget') {
    if (!opt.yes) throw new Refusal('input-invalid', `This wipes the Mac's password, the KVM's admin password, the outbox token, the plug's password and a second login's password from ${name}'s KVM and stops the sitter. If it has a plug, run housesitter plug ${name} wifi first, which keeps the password on this Mac; without it the plug needs its button held for 10 seconds before it can be set up again. Run again with --yes.`);
    const sh = sitterSsh(mac);
    const r = await sh(`python3 /etc/kvmd/user/housesitter/sitter.py forget && (systemctl disable --now housesitter 2>/dev/null || { python3 /etc/kvmd/user/housesitter/sitter.py cron-heal remove >/dev/null 2>&1; /etc/init.d/S99housesitter stop; }; true)`);
    if (r.status !== 0) throw new Refusal('action-failed', sshWhy(r, 'forget'));
    say(`forgot: ${String(r.stdout).trim()}; the sitter is stopped. Your Keychain items are untouched (security delete-generic-password -s housesitter …).`);
    return 0;
  }

  if (cmd === 'unlock' && (!!opt.trial || !!opt.hold)) {
    // Arming the one supervised try is an operator act over SSH, never through the GitHub outbox.
    const r = await sitterSsh(mac)(`python3 /etc/kvmd/user/housesitter/sitter.py ${opt.trial ? 'password-trial' : 'password-hold'}`);
    if (r.status !== 0) throw new Refusal('action-failed', sshWhy(r, opt.trial ? 'unlock --trial' : 'unlock --hold'));
    say(!!opt.trial
      ? `armed one supervised try. Restart the Mac now and watch: housesitter proof ${name} --record ./proof. The sitter types once, only where it sees the password field; if the desktop follows within 2 minutes the password is verified, otherwise it goes back to unverified and types nothing more.`
      : 'held: the password is unverified again, and nothing is typed until you arm a trial.');
    return 0;
  }

  if (cmd === 'alert-test') {
    // An operator act over SSH, never through the GitHub outbox: the sitter sends one real stuck message, marked TEST.
    const r = await sitterSsh(mac)(onSitter(mac, `alert-test${opt.again ? ' --again' : ''}`));
    let j = {};
    try { j = JSON.parse(String(r.stdout).trim().split('\n').at(-1)); } catch { j = { ok: false, code: 'action-failed', result: sshWhy(r, 'alert-test').slice(0, 300) }; }
    if (json) emit(j); else say(j.ok ? `✓ sent through ${mac.notify?.kind || 'the notify channel'}: ${j.result}\n  title: ${j.sent?.title}\n  body:  ${String(j.sent?.body || '').replace(/\n/g, ' / ')}` : `✗ ${j.result}`);
    return j.ok ? 0 : 1;
  }

  if (cmd === 'learn-prompt') {
    if (!opt['i-see-the-field']) throw new Refusal('input-invalid', `Teach the sitter ${name}'s password prompt only while you can see the FileVault or login password field (or, with --grid, the login window's list of users) on the KVM's own picture (housesitter screenshot ${name}). Then run again with --i-see-the-field.`);
    let grid = '';
    if (!!opt.grid && !!opt.filevault) throw new Refusal('input-invalid', '--grid and --filevault are two different lessons: a list of users is only ever clicked, never typed into. Teach each on its own.');
    if (opt.grid) {
      const [gx, gy] = [Number(rest[0]), Number(rest[1])];
      if (!(gx > 0 && gx < 1 && gy > 0 && gy < 1)) throw new Refusal('input-invalid', '--grid needs your account tile as two fractions of the screen, like --grid 0.48 0.87 (x then y, from housesitter screenshot)');
      grid = ` --grid ${gx} ${gy}`;
    }
    if (opt['switch-to'] !== undefined) {
      const spot = rest.map(Number);
      if (opt.grid || opt.filevault || !['second', 'agent'].includes(opt['switch-to']) || ![0, 4].includes(spot.length) || !spot.every((v) => v > 0 && v < 1)) {
        throw new Refusal('input-invalid', `--switch-to second or --switch-to agent, on its own at that login's password form; or, with the user menu open, with the menu's name and the person's name in it as four fractions of the screen, like --switch-to second 0.9 0.01 0.9 0.08 (from housesitter screenshot ${name})`);
      }
      const t = await sitterSsh(mac)(onSitter(mac, `learn-prompt --switch-to ${[opt['switch-to'], ...spot].join(' ')}`));
      if (t.status !== 0) throw new Refusal(t.status === 2 ? 'input-invalid' : 'action-failed', sshWhy(t, 'learn-prompt'));
      const { left } = JSON.parse(String(t.stdout).trim().split('\n').at(-1));
      if (json) emit({ ok: true, left }); else say(`learned. ${left.length ? `${left.length} of 4 screens still to teach; housesitter doctor ${name} names the next` : `All 4 screens are taught; housesitter doctor ${name} says whether anything else is missing`}.`);
      return 0;
    }
    const r = await sitterSsh(mac)(onSitter(mac, `learn-prompt${opt.filevault ? ' --filevault' : ''}${grid} taught over SSH by an operator who saw the screen`));
    if (r.status !== 0) throw new Refusal(r.status === 2 ? 'input-invalid' : 'action-failed', sshWhy(r, 'learn-prompt'));
    say(`learned: ${String(r.stdout).trim()}. The sitter types only where a frame matches this.`);
    return 0;
  }

  if (cmd === 'want-desktop') {
    const r = await sitterClient(mac).op('want_desktop', { minutes: Number(opt.minutes) || 10 });
    if (json) emit(r); else say(`${r.ok ? '✓' : `✗ ${r.code}`} want-desktop: ${typeof r.result === 'string' ? r.result : `${r.result?.unlock || ''}${r.result?.minutes ? ` (the request stands for ${r.result.minutes} min)` : ''}`}${r.via ? `\n  via ${r.via}` : ''}`);
    return r.ok ? 0 : r.code === 'action-unavailable' || r.code === 'input-invalid' ? 2 : 1;
  }

  if (cmd === 'revive') {
    const r = await sitterClient(mac).op('revive', {});
    if (json) emit(r); else say(`${r.ok ? '✓' : `✗ ${r.code}`} revive: ${typeof r.result === 'string' ? r.result : `${r.result?.restarted ? 'streamer restarted' : ''}; screen reads as ${r.result?.screen}${r.result?.note ? ` — ${r.result.note}` : ''}`}${r.via ? `\n  via ${r.via}` : ''}`);
    return r.ok ? 0 : r.code === 'action-unavailable' || r.code === 'input-invalid' ? 2 : 1;
  }

  if (cmd === 'plug') return plugCmd(mac);

  if (['unlock', 'power-cycle', 'power-on'].includes(cmd)) {
    const opArgs = opt.attended ? { attended: true } : cmd === 'unlock' && opt['attended-test'] ? { attended_test: true } : {};
    if (opArgs.attended_test && !sitterClient(mac).routes.some((x) => x.via.startsWith('ssh'))) { say('✗ attended tests run over SSH only, and there is no SSH route to this KVM'); return 2; }
    const r = await sitterClient(mac).op(cmd.replace('-', '_'), opArgs);
    if (json) emit(r); else say(`${r.ok ? '✓' : `✗ ${r.code}`} ${cmd}: ${typeof r.result === 'string' ? r.result : JSON.stringify(r.result)}${r.via ? `\n  via ${r.via}` : ''}`);
    return r.ok ? 0 : r.code === 'action-unavailable' || r.code === 'input-invalid' ? 2 : 1;
  }

  if (cmd === 'ls' || cmd === 'do') {
    const R = await reinsLayer();
    const [kvm, sit] = await Promise.all([kvmLook(mac).catch(() => null), readSitterStatus(mac)]);
    const scr = R.screen(name, { kvm, sitter: sit.status, sitterRead: sit.reading, via: { kvm: kvm?.via || null, sitter: sit.via || null }, beatMin: mac.outbox?.beat_min });
    if (cmd === 'ls') { console.log(JSON.stringify(scr, null, json ? 0 : 2)); return 0; }
    const action = rest[0];
    const input = rest[1] ? JSON.parse(rest[1]) : {};
    let h;
    const out = await R.run(name, action, input, { scr, hands: async () => (h = await hands(mac)), sitter: sitterOps(mac) });
    if (out.result?.type === 'image') {
      out.result = { ...out.result, source: { ...out.result.source, data: `<${out.result.source.data.length} base64 characters>` }, file: saveShot(name, Buffer.from(out.result.source.data, 'base64')) };
      remember(mac, h);
    }
    emit(out);
    return 0;
  }

  if (['click', 'type', 'key', 'scroll', 'computer'].includes(cmd)) othersActing(mac);
  const h = await hands(mac);
  if (cmd === 'screen-clear') {
    const s = await h.screenshot({ maxWidth: 3840 }); // not remembered: run between a screenshot and a click, it must not move the click
    const f = opt.out || saveShot(name, s.image);
    if (opt.out) fs.writeFileSync(f, s.image);
    const lines = ScreenClear.visionText(f);
    const actions = ScreenClear.readActions({ mac: mac.name, since: Date.now() - ScreenClear.QUIET_MS });
    const v = ScreenClear.verdict({ screen: ScreenClear.readScreen(lines, s), actions, me: ScreenClear.actorOf() });
    if (json) emit({ file: f, via: s.via, read_with: lines ? 'macOS Vision' : null, ...v }); else say(ScreenClear.renderClear(v, { file: f, via: s.via }));
    return v.clear === true ? 0 : v.clear === false ? 2 : 1;
  }
  if (cmd === 'screenshot') {
    const s = await h.screenshot({ maxWidth: Number(opt['max-width']) || undefined });
    const f = opt.out || saveShot(name, s.image);
    if (opt.out) fs.writeFileSync(f, s.image);
    remember(mac, h);
    const src = frameSource(s.frame);
    // A frame the sitter marked "offline" was taken without kvmd confirming live video, so it may be a stale buffered
    // frame or a placeholder, not the Mac's screen now. Never present it as a live picture.
    const offline = src ? !src.live : false;
    if (json) emit({ file: f, width: s.width, height: s.height, real: s.real, via: s.via, frame: s.frame || null, live: src ? src.live : null, ...(s.older_sitter ? { older_sitter: true } : {}) });
    else say(`${f}  ${s.width}x${s.height} (the Mac drives ${s.real.width}x${s.real.height}) via ${s.via}${offline ? '\n  ⚠ taken WITHOUT live video — this may be a stale or placeholder frame, not the Mac\'s screen now' : ''}`);
    return 0;
  }
  if (cmd === 'click') { const r = await h.click(Number(rest[0]), Number(rest[1]), { button: opt.right ? 'right' : 'left', double: !!opt.double }); json ? emit(r) : say(`clicked ${rest[0]},${rest[1]} in the ${r.picture.width}x${r.picture.height} screenshot via ${r.via}`); return 0; }
  if (cmd === 'type') { const r = await h.type(rest.join(' ')); json ? emit(r) : say(`typed via ${r.via}`); return 0; }
  if (cmd === 'key') { const r = await h.key(rest[0]); json ? emit(r) : say(`pressed ${rest[0]} via ${r.via}`); return 0; }
  if (cmd === 'scroll') { const r = await h.scroll(null, null, { direction: rest[0] || 'down', amount: Number(rest[1]) || 3 }); json ? emit(r) : say(`scrolled via ${r.via}`); return 0; }
  if (cmd === 'computer') {
    const out = await h.computer(JSON.parse(rest[0] || '{}'));
    if (out.type === 'image') { const f = saveShot(name, Buffer.from(out.source.data, 'base64')); remember(mac, h); emit(opt.base64 ? out : { ...out, source: { ...out.source, data: `<${out.source.data.length} base64 characters>` }, file: f }); } else emit(out);
    return 0;
  }
  throw new Refusal('action-unavailable', `unknown command ${cmd} (housesitter help)`);
}

async function setUpCmd(mac) {
  if (process.platform !== 'darwin') throw new Refusal('action-unavailable', 'set-up reads the picture with macOS Vision: run it on a Mac');
  const sitter = sitterClient(mac);
  const st = await SetUp.ready({ mac, status: () => sitter.status() });
  const begin = async () => {
    if (st.setup) return;
    const r = await sitterSsh(mac)(onSitter(mac, `setup-mode on --mac '${mac.name.replace(/'/g, `'\\''`)}'`));
    if (r.status !== 0) throw new Refusal('action-failed', `setup mode did not turn on: ${r.stderr.trim().slice(0, 160)}`);
    say('Setup mode is on for 6 hours: until then the sitter does not unlock or power-cycle this Mac.');
  };
  const h = driver(outboxTransport(mac.name, { send: (op, args) => sitter.op(op, args) }), { mac: mac.name });
  let last;
  const look = async () => {
    // A look right after a click can find no picture; the next one does.
    for (let i = 0; ; i++) {
      try {
        const s = await h.screenshot({ maxWidth: 3840 });
        if (last) fs.rmSync(last, { force: true }); // only the one it stopped on is of use
        const file = last = saveShot(mac.name, s.image);
        const lines = ScreenClear.visionText(file, { parts: SetUp.PARTS });
        if (!lines) throw new Refusal('action-failed', `macOS could not read the text in ${file}`);
        return { lines, file, frame: s.frame, width: s.width, height: s.height, blueAt: (at) => ScreenClear.blueAt(file, at) };
      } catch (e) { if (i === 4) throw e; await new Promise((r) => setTimeout(r, 2000)); }
    }
  };
  const values = { full_name: opt['full-name'], short_name: opt['short-name'], region: opt.region || SetUp.hereRegion() };
  othersActing(mac);
  const r = await SetUp.setUp({ look, hands: h, values, begin, say: (t) => say(`✓ ${t}`), typeSecret: async (secret, prompt, seen) => {
    const x = await sitter.op('type_secret', { name: secret, prompt, seen });
    return x.ok ? null : `the KVM did not type the ${secret} password: ${x.result}`;
  } });
  if (json) emit({ name: mac.name, ...r });
  else if (r.ok) say(`${mac.name} is at a desktop.${r.did.length || st.setup ? ` Setup mode is still on. When the setup is finished, on the KVM as root: ${onSitter(mac, 'setup-mode off')}` : ''}\n  ${r.file}`);
  else say(`✗ Stopped${r.at ? ` at "${r.at}"` : ''}: ${r.why}.\n${r.file ? `  picture: ${r.file}\n  text: ${r.text.join(' | ') || 'none'}\n` : ''}  Answer this one screen, then run set-up again: it goes on from what is on the screen. Run housesitter screenshot ${mac.name} first and click in that picture's pixels, not this one's.`);
  return r.ok ? 0 : 1;
}

// No lock: a session about to act on a screen another session acted on in the last few minutes is told so, and decides.
function othersActing(mac) {
  const me = ScreenClear.actorOf();
  const others = ScreenClear.readActions({ mac: mac.name, since: Date.now() - ScreenClear.QUIET_MS }).filter((a) => a.actor !== me);
  if (!others.length) return;
  const last = others[others.length - 1];
  process.stderr.write(`! ${others.length} action(s) on ${mac.name}'s screen from another session in the last 5 minutes, the last a ${last.action} by ${last.actor} at ${last.at}. Run housesitter screen-clear ${mac.name} and hold off if it is still working.\n`);
}

function spawnStty(mode) { spawnSync('stty', [mode], { stdio: 'inherit' }); }

// Record what the KVM sees while the Mac restarts: numbered frames, the sitter's state beside each, a timeline, and the
// KVM's own log (src/proof.mjs). Each frame is decoded and read on the KVM; a JPEG leaves it only when the frame isn't a
// desktop (--all-frames to keep those too), so a recording never carries your desktop or its notifications.
async function proof(mac) {
  const dir = path.resolve(opt.record || `proof-${mac.name}-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}`);
  return recordProof({
    mac,
    dir,
    version: VERSION,
    minutes: opt.minutes,
    every: opt.every,
    allFrames: !!opt['all-frames'],
    sit: sitterClient(mac),
    ssh: sitterSsh(mac),
    onSitter: (a) => onSitter(mac, a),
    say,
  });
}

// What to say when GitHub refused for its rate limit; null for any other error, which keeps its own advice.
function rateLimitAdvice(e, next = 'Try again') {
  const until = Peer.rateLimitedUntil(e, Date.now());
  return until == null ? null : `GitHub's rate limit is in force. ${next} after ${new Date(until).toISOString().replace(/\.\d{3}Z$/, 'Z')}`;
}

// `housesitter fleet run <host> <step> | --status | --serve`: ask another Mac to run an allowlisted step; see src/fleet-run.mjs.
async function fleetRun() {
  const dir = path.dirname(configPath());
  const cfg = loadConfig();
  const gh = Fleet.fleetClient();
  const gistId = Fleet.fleetGistId();
  const host = FleetRun.hostName(cfg);
  const wrap = (fn) => fn().catch((e) => { if (e.code === 'input-invalid') throw new Refusal('input-invalid', e.message); const limited = rateLimitAdvice(e); if (limited) throw new Refusal('action-failed', `fleet run: ${limited}`); throw new Refusal('action-failed', `fleet run: ${e.message}. Check that gh is signed in (gh auth status) with a token that may write gists, and that HOUSESITTER_FLEET_GIST names the fleet gist`); });
  if (opt.serve) {
    const allow = FleetRun.allowlist(cfg);
    const r = await wrap(() => FleetRun.pass({ gh, gistId, dir, host, allow, log: (l) => { if (!json && !opt.quiet) console.log(l); } }));
    const ran = r.handled.map((h) => `; ${h.id} ${h.step}: ${h.outcome}`).join('');
    if (json) emit({ host, steps_allowed: Object.keys(allow), ...r }); else if (r.action === 'rate-limited') say(`fleet run: GitHub rate limit; waiting until ${r.retry_at} before trying again${ran}`);
    else if (!opt.quiet) say(`fleet run (${host}): ${r.action}${ran}`);
    return r.handled.some((h) => h.outcome !== 'ok') ? 1 : 0;
  }
  if (opt.status) {
    const g = await wrap(async () => (await gh.get(gistId)).body);
    let rows = FleetRun.runRows(g);
    if (opt.id) rows = rows.filter((r) => r.id === opt.id);
    if (rows.length === 0 && opt.id) throw new Refusal('input-invalid', `no run request ${opt.id} in the fleet gist`);
    if (json) emit({ rows }); else console.log(FleetRun.renderRows(rows).join('\n'));
    return rows.some((r) => ['failed', 'timeout', 'refused', 'expired'].includes(r.state)) ? 1 : 0;
  }
  const hostArg = rest[0], stepArg = rest[1];
  need(hostArg && stepArg, 'housesitter fleet run <host> <step> [--wait <seconds>] | housesitter fleet run --status [--id <id>]');
  const req = await wrap(async () => FleetRun.requestRun({ gh, gistId, dir, from: host, to: hostArg.toLowerCase(), step: stepArg, knownHosts: Object.keys(Fleet.beatsFromGist((await gh.get(gistId)).body)) }));
  if (!json) say(`asked ${req.to} to run "${req.step}" (request ${req.id}, expires ${req.expires_at}); it picks it up on its next pass, within about a minute. Result: housesitter fleet run --status --id ${req.id}`);
  const waitSec = Number(opt.wait) || 0;
  let row = null;
  // The request is already in the gist, and asking again would run the step twice.
  const unread = (e) => {
    const look = `run housesitter fleet run --status --id ${req.id}`;
    throw new Refusal('action-failed', `fleet run: ${req.to} was asked to run "${req.step}", so don't ask again, but its result could not be read: ${rateLimitAdvice(e, `To see it, ${look}`) ?? `${e.message}. To see it, ${look}`}`);
  };
  for (const until = Date.now() + waitSec * 1000; waitSec && Date.now() < until;) {
    await new Promise((r) => setTimeout(r, 15000));
    row = FleetRun.runRows((await gh.get(gistId).catch(unread)).body).find((r) => r.id === req.id);
    if (row && row.state !== 'pending') break;
  }
  if (json) emit({ request: req, ...(row ? { result: row } : {}) }); else if (row && row.state !== 'pending') console.log(FleetRun.renderRows([row]).join('\n'));
  return row && row.state !== 'pending' && row.state !== 'ok' ? 1 : 0;
}

// `housesitter peer send|inbox|flush|watch`: Ouroboros's end of the peer link with Housesitter; see src/peer.mjs.
async function peerCmd() {
  let user;
  try { user = loadConfig().peer?.user; } catch { user = undefined; }
  const p = Peer.peer({ dir: path.dirname(configPath()), user, from: Peer.sender({ as: opt.as }), signer: PeerSign.loadKey(path.dirname(configPath())) });
  if (name === 'authorize') {
    // Your standing word, in the config; the KVM reads it from peer-trust.json, put there over root SSH like any secret.
    const cfg = loadConfig();
    const macName = rest[0];
    need(macName, 'housesitter peer authorize <mac> [--by <you>] [--ops root-key,seal-secret,signin] [--quote "<your words>"]');
    const mac = macConfig(macName); // an unknown Mac refuses here, before anything is recorded or sent
    const ops = PeerSign.parseOps(opt.ops);
    const sa = { by: opt.by || 'Ari', on: new Date().toISOString().slice(0, 10), ops, quote: opt.quote || 'standing authorization for signed peer requests' };
    saveConfig({ ...cfg, peer: { ...(cfg.peer || {}), standing_auth: sa } });
    const r = await pushPeerTrust({ configFile: configPath(), deps: { ssh: sitterSsh(mac) } });
    if (!r.ok) throw new Refusal('action-failed', `recorded in the config, but the KVM did not take it: ${r.detail}. Run housesitter peer authorize ${macName} again once the KVM is reachable`);
    json ? emit({ ok: true, standing_auth: sa, ...r }) : say(`recorded: ${sa.by} authorizes signed requests for ${PeerSign.formatOps(sa.ops)}; key ${r.kid} is on the KVM`);
    return 0;
  }
  const waiting = (r) => (r.rate_limited ? `GitHub asked us to wait; it goes out after ${r.retry_at}`
    : r.error ? `it goes out at the next flush (${r.error})` : 'it goes out at the next flush');
  if (name === 'send') {
    const text = rest.join(' ');
    need(text, 'housesitter peer send <text> --why <reason> [--re <id>] [--as <sender>] [--op root-key|seal-secret|signin] [--now]');
    const r = await p.send(text, { re: opt.re, op: opt.op, to: opt.to || 'housesitter', now: !!opt.now });
    json ? emit(r) : say(r.status === 'sent'
      ? `sent ${r.id} to ${r.to}${r.pruned?.length ? ` (cleared ${r.pruned.length} over a day old)` : ''}`
      : `queued ${r.id} for ${r.to}: ${waiting(r)}`);
    return 0;
  }
  if (name === 'flush') {
    const r = await p.flush({ now: !!opt.now });
    json ? emit(r) : say(r.sent.length ? `sent ${r.sent.length} queued message${r.sent.length === 1 ? '' : 's'}` : r.queued ? `${r.queued} queued: ${waiting(r).replace(/\bit goes/, 'they go')}` : 'nothing queued');
    return 0;
  }
  if (name === 'inbox') {
    const r = await p.inbox({ mark: !opt.peek });
    if (json) emit(r);
    else say(r.messages.length ? r.messages.map((m) => `${m.at}  ${m.from || '?'}  ${m.id}${m.re ? ` (re ${m.re})` : ''}\n${m.text}`).join('\n\n') : 'nothing new');
    return 0;
  }
  if (name === 'drill') {
    const file = path.join(path.dirname(configPath()), 'drill.json'), write = (d) => fs.writeFileSync(file, `${JSON.stringify(d, null, 2)}\n`);
    const was = (() => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } })();
    const macs = Object.fromEntries(Object.entries(was?.macs || {}).filter(([, until]) => Date.parse(until) > Date.now())); // the KVMs --end has to reach, and until when
    if (opt.end) {
      const { macs: _, ...d } = was || {}, over = { ...d, until: new Date().toISOString() }, kvms = [];
      if (was) write({ ...over, macs });
      for (const on of Object.keys(macs)) {
        const { never, why } = await markDrill(over, on);
        kvms.push({ mac: on, ...(why && !never ? { why, until: macs[on] } : {}) });
        if (!why || never) delete macs[on];
        write({ ...over, macs });
      }
      const left = kvms.filter((k) => k.why);
      if (json) emit({ ok: !left.length, ended: was?.label || null, ...(kvms.length ? { kvms } : {}) });
      else {
        say(was ? `drill "${was.label}" ended` : 'no drill');
        for (const k of left) say(`✗ ${k.mac}'s KVM may go on with it until ${k.until}: ${k.why}. Run this again once it answers`);
      }
      return left.length ? 1 : 0;
    }
    const label = rest.join(' ');
    need(label, 'housesitter peer drill <label> [--minutes 60] [--mac <mac>] | housesitter peer drill --end');
    const on = opt.mac ? macConfig(opt.mac).name : ownKvm(loadConfig());
    const minutes = Math.max(1, Number.parseInt(opt.minutes || '60', 10) || 60);
    const d = { label, from: new Date().toISOString(), until: new Date(Date.now() + minutes * 60e3).toISOString() };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // Written before the KVM is asked: a connection that drops late may have left the mark there.
    const before = on && macs[on];
    write({ ...d, macs: on ? { ...macs, [on]: before > d.until ? before : d.until } : macs });
    const { never, ...kvm } = on ? await markDrill(d, on) : {};
    if (never) write({ ...d, macs });
    else if (on && !kvm.why) write({ ...d, macs: { ...macs, [on]: d.until } });
    const said = on && (opt.mac || !never), failed = !!(kvm.why && opt.mac);
    if (json) emit({ ok: !failed, ...d, ...(said ? { kvm } : {}) });
    else {
      say(`drill "${label}" until ${d.until}: everything sent on the peer link says "[planned drill: ${label}]"`);
      if (said) say(kvm.why ? `✗ ${on}'s KVM was not marked as far as this Mac knows, so its sitter may still tell you when Housesitter has not replied: ${kvm.why}` : `✓ on ${on}'s KVM too: its sitter holds "has not replied" until then`);
    }
    return failed ? 1 : 0;
  }
  if (name === 'watch') {
    const every = Math.max(5, Number.parseInt(opt.every || '30', 10) || 30);
    const w = peerWatch({ p, dir: path.dirname(configPath()), agent: opt.agent || 'ouroboros', ouro: opt.ouro || which('ouro'), bin: path.join(ROOT, 'bin', 'housesitter.mjs'), every, print: !!opt.once || process.stdout.isTTY ? (l) => console.log(l) : () => {} });
    if (opt.once) { await w.tick(); return 0; }
    return w.run();
  }
  throw new Refusal('input-invalid', `peer: unknown subcommand ${name || ''} (send, inbox, flush, watch, drill, authorize)`);
}

// `housesitter plug <mac> adopt [ip]|status|prove|watch --kvm`: the plug on the KVM's own cord (src/kvm-plug.mjs).
async function kvmPlugCmd(mac, sub) {
  if (sub === 'find') {
    const all = await Plug.find();
    if (json) emit(all); else say(all.length ? all.map((d) => `${d.ip}  ${d.id}  ${d.model || ''} gen ${d.gen ?? '?'}  mac ${d.mac}${Plug.isPlug(d) ? '  (a plug)' : ''}${d.auth_en ? '  password set' : ''}`).join('\n') : 'no Shelly answered on this network (is the plug on this Wi-Fi yet? In the Shelly app: Add device, then this network)');
    return all.length ? 0 : 1;
  }
  const name = mac.name;
  const store = secretStore();
  const ref = mac.kvm?.plug_password || `keychain:housesitter/${name}-kvm-plug`;
  const label = KvmPlug.jobLabel(name);
  if (sub === 'watch' && opt.uninstall) { const r = await Rec.uninstallAgent({ label }); say(`stopped: this Mac no longer power-cycles ${name}'s KVM (${r.plist} removed)`); return 0; }
  const quick = sshRunner(name, kvmHost(mac), { run: (bin, args, o) => spawnSync(bin, args, { ...o, timeout: KvmPlug.SSH_MS }) });
  // The plug the sitter switches for the Mac, from its own config: this Mac may have no record of it.
  const macPlug = async () => { const r = await quick(`cat ${sitterDir(mac)}/config.json`); try { return JSON.parse(r.stdout).power ?? null; } catch { return undefined; } };
  if (sub === 'adopt') {
    // By address, always: the only plug that answers could be the Mac's.
    if (!rest[1]) throw new Refusal('input-invalid', `name the plug on the KVM's cord: housesitter plug ${name} adopt <ip> --kvm (housesitter plug ${name} find --kvm lists them)`);
    const d = await Plug.shellyInfo(rest[1]);
    if (!d || !Plug.isPlug(d)) throw new Refusal('action-unavailable', `no Shelly plug answered at ${rest[1]} (housesitter plug ${name} find --kvm lists the ones on this network)`);
    const taken = KvmPlug.plugTaken(d, await macPlug());
    if (taken) throw new Refusal('input-invalid', `not adopted: ${taken}`);
    let pw = store.has(ref) ? store.get(ref) : null;
    if (!pw) { pw = Plug.newPassword(); store.set(ref, pw); }
    const c = await Plug.configure(d.ip, d, pw, { name: `${name}-kvm-power` });
    const marks = Object.entries(c.checks).map(([k, v]) => `${v ? '✓' : '✗'} ${k}`).join(' · ');
    if (!c.ok) throw new Refusal('action-failed', `the plug didn't read back as set: ${marks}. Run housesitter plug ${name} adopt ${d.ip} --kvm again`);
    const plug = { kind: 'shelly', url: `http://${d.ip}`, mac: c.mac || d.mac, id: d.id, model: d.model || null, gen: d.gen ?? null, auth: true, adopted_at: new Date().toISOString() };
    updateMac(name, (m) => { m.kvm = { ...m.kvm, plug, plug_password: ref }; });
    say(`✓ ${d.id} at ${d.ip}: ${marks}. It is ${c.on ? 'on' : 'OFF'}, ${c.watts ?? '?'} W.\n  Next, with only the KVM's power cord on it: housesitter plug ${name} prove --kvm --attended`);
    return 0;
  }
  if (!['status', 'prove', 'watch'].includes(sub)) throw new Refusal('input-invalid', `plug --kvm: unknown subcommand ${sub} (find, adopt, status, prove, watch)`);
  const p = mac.kvm?.plug;
  if (!p) throw new Refusal('action-unavailable', `${name}'s KVM has no plug on this Mac yet: housesitter plug ${name} adopt <ip> --kvm`);
  // Read when used: a Keychain that refuses is then a plug this Mac can't use, which the watch reports.
  let pw = null;
  const key = () => { pw ??= store.get(ref); return pw; };
  const read = async () => {
    const r = await Plug.readPlug(p, key());
    if (r.moved) { p.url = r.url; updateMac(name, (m) => { m.kvm.plug.url = r.url; }); }
    return r;
  };
  const at = () => new URL(p.url).hostname;
  const cut = () => KvmPlug.cut(at(), key());
  const file = KvmPlug.statePath(name);
  if (sub === 'status') {
    const here = await read().catch((e) => ({ error: e.message }));
    const watching = fs.existsSync(Rec.agentPath(label));
    const st = KvmPlug.loadState(file);
    if (json) emit({ name, plug: p.id, here, watching, state: st });
    else say(`${name}'s KVM is on plug ${p.id || ''}\n  the plug:  ${here.error ? `✗ ${here.error}` : `${here.on ? 'on' : 'OFF'}, ${here.watts ?? '?'} W`}\n  watching:  ${watching ? `every minute from this Mac${st.last_look_at ? `; last look ${new Date(st.last_look_at).toLocaleString()}: ${st.why}` : '; no look yet'}` : `no (housesitter plug ${name} watch --kvm --install)`}`);
    return here.error ? 1 : 0;
  }
  const sitterNow = async () => { const j = JSON.parse(String((await quick(onSitter(mac, 'do status'))).stdout).trim().split('\n').at(-1) || '{}'); return j.ok ? j.result : null; };
  if (sub === 'prove') {
    if (!opt.attended) throw new Refusal('input-invalid', `this cuts the power of ${name}'s KVM for ${KvmPlug.CUT_SEC} s. Run it while someone is watching, with --attended, and only once the KVM's cord alone is on the plug.`);
    await read();
    const taken = KvmPlug.plugTaken(p, await macPlug());
    if (taken) throw new Refusal('action-unavailable', `nothing was cut: ${taken}`);
    const r = await KvmPlug.prove({ bootId: async () => { const b = await quick('cat /proc/sys/kernel/random/boot_id'); return b.status === 0 ? b.stdout.trim() : null; }, sitterAt: async () => (await sitterNow())?.at ?? null, cut });
    if (!r.ok) throw new Refusal('action-failed', `the KVM's power-cut proof did not pass: ${r.why}`);
    if (json) emit(r); else say(`✓ power cut → the KVM answers in ${r.boot_s} s → its sitter looks again in ${r.sitter_s} s. Next: housesitter plug ${name} watch --kvm --install`);
    return 0;
  }
  if (opt.install) {
    if (!kvmHost(mac)) throw new Refusal('action-unavailable', `this Mac has no address for ${name}'s KVM, so it would always look dead: housesitter adopt records one`);
    const env = { PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin', HOME: os.homedir() };
    const program = [Watch.stableNode(process.execPath), Deploy.liveBin(fileURLToPath(import.meta.url)), 'plug', name, 'watch', '--kvm', '--quiet', '--why', 'installed with housesitter plug watch --kvm --install', ...(opt.agent ? ['--agent', opt.agent] : [])];
    const r = await Rec.installAgent({ label, program, env, every: KvmPlug.EVERY_SEC, logName: `housesitter-kvm-plug-${name}.log` });
    if (!r.ok) throw new Refusal('action-failed', `launchctl would not load ${label}: ${r.error}`);
    say(r.skipped || `✓ this Mac now looks at ${name}'s KVM every minute (${label}) and cuts its power only when it has been unreachable for ${KvmPlug.DEAD_MIN} min, or still blind ${KvmPlug.DEAD_MIN} min after a restart of its video, at most ${KvmPlug.MAX_CUTS} times a day. Log: ${r.log}`);
    return 0;
  }
  const see = () => KvmPlug.look({
    plug: read,
    ssh: () => quick('true'),
    https: async () => (await Promise.all((mac.kvm.endpoints || []).map((e) => KvmPlug.httpsAnswers(e.url)))).some(Boolean),
    // Only a look the sitter has just taken says what it sees now.
    sitter: async () => { const s = await sitterNow(); return Watch.fresh({ status: s }, Date.now()).ok ? s : null; },
    outboxAt: async () => {
      if (!mac.outbox?.gist) return null;
      const gh = O.gistClient({ token: () => (mac.outbox.token && store.get(mac.outbox.token)) || O.ghCliToken() });
      return (await O.readStatus(name, mac.outbox, gh))?.at ?? null;
    },
  });
  const tellAgent = Rec.realTell({ state: Copilot.stateDir(), ...(opt.agent ? { agent: opt.agent } : {}) });
  setTimeout(() => { console.error(`${new Date().toISOString()} gave up on a look that took over ${KvmPlug.PASS_MS / 60000} min`); process.exit(1); }, KvmPlug.PASS_MS).unref();
  const r = await KvmPlug.pass({
    name, look: see, cut, on: () => KvmPlug.turnOn(at(), key()), beatMin: mac.outbox?.beat_min ?? 10,
    revive: async () => { const x = await sitterClient(mac).op('revive', {}); if (!x.ok) throw new Error(String(x.result)); return `the screen reads as ${x.result?.screen}`; },
    tell: async (title, body) => (await tellAgent(`${title}. ${body}`)).ok,
    load: () => KvmPlug.loadState(file), save: (s) => KvmPlug.saveState(file, s),
  });
  if (json) emit({ act: r.act, why: r.why, did: r.did }); else if (!opt.quiet || r.act) console.log(`${new Date().toISOString()} ${r.why}${r.did ? `; ${r.did}` : ''}`);
  return 0;
}

// `housesitter plug <mac> find|adopt [address]|status|on|off|prove`: the plug on the Mac's cord. The sitter does all of it, over
// Bluetooth; this asks it and says what it answered. See src/plug.mjs.
async function plugCmd(mac) {
  const sub = rest[0] || 'status';
  if (opt.kvm) return kvmPlugCmd(mac, sub);
  const ask = (args) => Plug.askSitter(sitterSsh(mac), onSitter(mac, args));
  const reads = (r) => `${r.on ? 'on' : 'OFF'}, ${r.watts ?? '?'} W`;
  if (sub === 'find') {
    const all = await ask('plug-find');
    if (json) emit(all); else say(Object.entries(all).map(([address, id]) => `${address}  ${id}`).join('\n') || `no Shelly plug answers ${mac.name}'s KVM over Bluetooth: is it plugged in, near the KVM?`);
    return Object.keys(all).length ? 0 : 1;
  }
  if (sub === 'adopt') {
    if (rest[1] && !/^([0-9A-F]{2}:){5}[0-9A-F]{2}$/i.test(rest[1])) throw new Refusal('input-invalid', `${rest[1]} is not a Bluetooth address; housesitter plug ${mac.name} find lists the plugs`);
    if (opt['dry-run']) { say(`would set up ${rest[1] || 'the one plug in reach'} from ${mac.name}'s KVM over Bluetooth: a password of its own, on after an outage, no auto-off, its cloud, Matter and own open Wi-Fi off, each read back; with nothing on it, switch it off for 4 s; then restart the sitter.`); return 0; }
    const r = await ask(`plug-adopt ${(rest[1] || '').toUpperCase()}`);
    const marks = Object.entries(r.checks).map(([k, v]) => `${v ? '✓' : '✗'} ${k}`).join('\n  ');
    if (!r.ok) throw new Refusal('action-failed', `the plug is not as it should be:\n  ${marks}\nRun housesitter plug ${mac.name} adopt again`);
    await sitterSsh(mac)('systemctl restart housesitter 2>/dev/null || /etc/init.d/S99housesitter restart >/dev/null 2>&1');
    if (json) emit(r); else say(`✓ ${r.power.id}: ${reads(r)}\n  ${marks}\n  Next: put the Mac's cord, and only that, on it after a clean shutdown. housesitter plug ${mac.name} status then says the Mac draws from it.`);
    return 0;
  }
  const plugRef = `keychain:housesitter/${mac.name}-plug`;
  if (sub === 'wifi') {
    // Two lines on stdin join it; with nothing there, this Mac learns where an already joined plug is.
    let typed = '';
    if (!process.stdin.isTTY) for await (const part of process.stdin) typed += part;
    const [ssid, pass] = typed.split('\n');
    if (ssid && !pass) throw new Refusal('input-invalid', 'give two lines on stdin: the network\'s name, then its password');
    const r = await Plug.askSitter(sitterSsh(mac), onSitter(mac, 'plug-wifi'), ssid ? JSON.stringify({ ssid, pass }) : '');
    secretStore().set(plugRef, r.password);
    const url = `http://${r.ip}`;
    const info = await Plug.shellyInfo(r.ip, { timeoutMs: 5000 });
    updateMac(mac.name, (m) => { m.plug = { url, mac: info?.mac ?? null }; });
    const now = await Plug.overWifi('status', { url }, r.password);
    if (json) emit({ ok: true, url, ...now }); else say(`✓ the plug answers this Mac at ${url} with its password: ${reads(now)}\n  When ${mac.name}'s KVM is down, housesitter plug ${mac.name} status, on and off go this way by themselves.`);
    return 0;
  }
  // The KVM first; when it doesn't answer at all, the plug itself over Wi-Fi, if this Mac knows the way.
  const reach = (args) => ask(args).catch(async (e) => {
    if (!e.silent || !mac.plug) throw e;
    return { ...await Plug.overWifi(sub, mac.plug, secretStore().get(plugRef), { attended: Boolean(opt.attended) }), over: 'wifi' };
  });
  if (sub === 'status') {
    const r = await reach('plug-status');
    if (json) emit(r); else if (r.over) say(`${mac.name}'s plug: ${reads(r)}, read over Wi-Fi: its KVM doesn't answer`);
    else say(`${mac.name}'s plug ${r.id}: ${reads(r)}\n  ${!r.feeds ? 'The Mac has not been seen drawing power from it, so it is never used on the Mac.' : r.proven_at ? "The Mac is on it, and the sitter may restart a frozen Mac with it by itself." : `The Mac is on it. A person starts every restart until this has passed: housesitter plug ${mac.name} prove --attended`}`);
    return 0;
  }
  if (sub === 'on' || sub === 'off') {
    const r = await reach(`plug-set ${sub}${opt.attended ? ' --attended' : ''}`);
    if (json) emit(r); else say(`${r.on === (sub === 'on') ? '✓' : '✗'} the plug reads ${reads(r)}${r.over ? ', over Wi-Fi: its KVM doesn\'t answer' : ''}`);
    return r.on === (sub === 'on') ? 0 : 1;
  }
  if (sub === 'prove') {
    if (!opt.attended) throw new Refusal('input-invalid', `this cuts ${mac.name}'s power for 10 s. Run it while you (or your agent) are watching, with --attended, and only once the Mac's cord alone is on the plug.`);
    const r = await Plug.prove({ ssh: sitterSsh(mac), dir: sitterDir(mac), say });
    if (!r.ok) throw new Refusal('action-failed', `the power-cut proof did not pass: ${r.why}`);
    await ask('plug-proven');
    if (json) emit(r); else say(`✓ power cut → boot seen in ${r.boot_s} s → desktop in ${r.desktop_s} s, unlocked by the sitter; the KVM stayed up. From now on the sitter may restart a frozen Mac by itself.`);
    return 0;
  }
  throw new Refusal('input-invalid', `plug: unknown subcommand ${sub} (find, adopt, status, on, off, wifi, prove)`);
}

// process.exit drops what a pipe has not taken yet (doctor --json reached a busy reader cut at 512 bytes), so wait for stdout.
const exit = (code) => process.stdout.write('', () => process.exit(code));
// Asked by the heartbeat, the OS-update job and the KVM watch, so each is checked by the others. It never fails the job asking.
async function agentsPass(state = Copilot.stateDir()) {
  if (!launchdJob) return;
  try { await Agents.pass({ state, tell: Rec.realTell({ state }) }); } catch (e) { console.error(`housesitter: could not check the launchd jobs: ${e.message}`); }
}

// Started by launchd itself, a job's exit code says whether it ran. What it found (a frozen app, a hub that is down) it has
// already told, and a 1 for that would look the same as a job that cannot start.
const launchdJob = process.ppid === 1 && /^bot\.ouro\.housesitter/.test(process.env.XPC_SERVICE_NAME || '') ? process.env.XPC_SERVICE_NAME : null;
// launchd can start a job that's listed as off before the hold job has turned it off, at login above all. A list that can't
// be read stops nothing here, so the jobs that report trouble still do.
const listedOff = () => { try { return loadConfig().launchd_disabled.includes(launchdJob); } catch { return false; } };
async function run() {
  if (!launchdJob || !listedOff()) return main();
  console.log(`${new Date().toISOString()} ${launchdJob} is listed under launchd_disabled in ${configPath()}, so it did nothing`);
  // launchd restarts this one whenever it ends, every ten seconds for as long as it's loaded.
  if (launchdJob === Copilot.KEEPER_LABEL) spawnSync('launchctl', ['bootout', `gui/${process.getuid()}/${launchdJob}`]);
  return 0;
}
run().then((code) => exit(launchdJob ? 0 : code ?? 0)).catch((e) => {
  const code = typeof e.code === 'string' && /^[a-z]+(-[a-z]+)*$/.test(e.code) ? e.code : 'action-failed';
  if (json && !emitted) emit({ ok: false, code, message: e.message, ...(e.available ? { available: e.available } : {}), ...(e.path ? { path: e.path } : {}), ...(e.result ? { result: e.result } : {}) });
  else console.error(`housesitter: ${e.message}${e.available ? `\n  available: ${e.available.join(', ')}` : ''}`);
  exit(launchdJob === CHECK_IN && e.cause instanceof CheckIn.TailnetUnavailable ? CheckIn.TAILNET_UNAVAILABLE_EXIT : code === 'action-unavailable' || code === 'input-invalid' || code === 'needs-why' ? 2 : 1);
});
