// `housesitter deploy`: a release is built and checked before anything points at it, the swap is one rename, jobs that
// ran the clone are rewritten and reloaded once, and three releases are kept by default. Fakes only: a temp git remote and
// clone, a temp home, and a fake launchctl. Nothing touches real launchd or the real ~/Library.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { KEEP_AWAKE } from '../src/recovery.mjs';
import { TAILNET_UNAVAILABLE_EXIT } from '../src/check-in.mjs';
import { EVERY_MS, judgeAgent, pass } from '../src/agent-health.mjs';
import { checkRelease, currentLink, defaultLaunchctl, deploy, liveBin, pickedByHand, programArgs, releasesRoot, renderDeploy, reloadUpdaters, shimPath, updaterLabel } from '../src/deploy.mjs';

const UID = 501;
const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const git = (cwd, args) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: GIT_ENV });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const binSource = (version, broken = false, dryBroken = false, dryNoMenu = false) => (broken ? 'const x = ;\n' : `if (process.argv.includes('--version')) { console.log('${version}'); process.exit(0); }\n${dryBroken ? "if (process.argv.includes('--dry-run')) console.log('cannot quit: hackamore failed: ERR_MODULE_NOT_FOUND');\n" : ''}${dryNoMenu ? "if (process.argv.includes('--dry-run')) { console.log('  2. cannot quit: hackamore sees no Quit menu item in GitHub Copilot'); process.exit(1); }\n" : ''}`);

// A remote that publishes releases as tags, and a clone of it where the Mac's job used to run from.
function fixture() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-deploy-'));
  const remote = path.join(base, 'remote');
  const home = path.join(base, 'home');
  const clone = path.join(home, 'code', 'housesitter');
  fs.mkdirSync(remote);
  git(remote, ['init', '-q', '-b', 'main']);
  const f = { base, remote, home, clone, agents: path.join(home, 'Library', 'LaunchAgents'), root: path.join(releasesRoot(home), 'housesitter') };
  f.publish = (version, { broken = false, dryBroken = false, dryNoMenu = false, prelude = '' } = {}) => {
    fs.mkdirSync(path.join(remote, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(remote, 'bin', 'housesitter.mjs'), prelude + binSource(version, broken, dryBroken, dryNoMenu));
    fs.writeFileSync(path.join(remote, 'bin', 'shepherd.mjs'), binSource(version));
    fs.writeFileSync(path.join(remote, 'package.json'), `${JSON.stringify({ name: 'fixture', version, private: true, type: 'module' })}\n`);
    git(remote, ['add', '-A']);
    git(remote, ['-c', 'commit.gpgsign=false', 'commit', '-qm', `release ${version}`]);
    git(remote, ['tag', `v${version}`]);
    return git(remote, ['rev-parse', 'HEAD']).slice(0, 12);
  };
  f.publish('0.9.0');
  fs.mkdirSync(path.dirname(clone), { recursive: true });
  git(base, ['clone', '-q', remote, clone]);
  return f;
}

// launchctl with no real effect: `print` answers for the labels in `loaded`; every other call succeeds and is recorded.
function fakeLaunchctl(loaded = new Set()) {
  return statefulLaunchctl(loaded);
}

function plist(label, args, { keepAlive = false, interval = null } = {}) {
  return `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0">\n<dict>\n  <key>Label</key><string>${label}</string>\n  <key>ProgramArguments</key>\n  <array>\n${args.map((a) => `    <string>${esc(a)}</string>`).join('\n')}\n  </array>\n  <key>RunAtLoad</key><true/>\n${interval ? `  <key>StartInterval</key><integer>${interval}</integer>\n` : ''}${keepAlive ? '  <key>KeepAlive</key><true/>\n' : ''}</dict>\n</plist>\n`;
}

function writePlist(f, label, text) {
  fs.mkdirSync(f.agents, { recursive: true });
  fs.writeFileSync(path.join(f.agents, `${label}.plist`), text);
}

const readPlist = (f, label) => fs.readFileSync(path.join(f.agents, `${label}.plist`), 'utf8');
const liveTarget = (f, name = 'housesitter') => fs.readlinkSync(currentLink(name, f.home));
const folders = (f, name = 'housesitter') => fs.readdirSync(path.join(releasesRoot(f.home), name)).filter((x) => !['current', 'history.json', '.jobs'].includes(x)).sort();

const run = (f, o = {}) => deploy({ name: 'housesitter', home: f.home, uid: UID, why: 'test', launchctl: fakeLaunchctl().fn, ...o });

test('a good deploy swaps current, rewrites and reloads the clone-pointing jobs, kicks the KeepAlive job that runs the release, and a second deploy rewrites nothing', async () => {
  const f = fixture();
  const first = await deploy({ name: 'housesitter', ref: 'v0.9.0', clone: f.clone, why: 'test', home: f.home, uid: UID, launchctl: fakeLaunchctl().fn });
  assert.equal(first.ok, true, JSON.stringify(first));
  const cloneBin = path.join(f.clone, 'bin', 'housesitter.mjs');
  const liveBinPath = path.join(currentLink('housesitter', f.home), 'bin', 'housesitter.mjs');
  writePlist(f, 'bot.ouro.housesitter.heartbeat', plist('bot.ouro.housesitter.heartbeat', ['/usr/local/bin/node', cloneBin, 'restart-copilot', '--heartbeat', '--quiet'], { interval: 30 }));
  writePlist(f, 'bot.ouro.housesitter.copilot-resume', plist('bot.ouro.housesitter.copilot-resume', ['/usr/local/bin/node', liveBinPath, 'restart-copilot', '--resume-only'], { keepAlive: true }));
  writePlist(f, 'bot.ouro.housesitter.keep-awake', plist('bot.ouro.housesitter.keep-awake', ['/usr/bin/caffeinate', '-imsu'], { keepAlive: true }));
  writePlist(f, 'bot.ouro.housesitter.watch-kvm.mini', plist('bot.ouro.housesitter.watch-kvm.mini', ['/usr/local/bin/node', cloneBin, 'watch-kvm', 'mini', '--once'], { interval: 60 }));
  writePlist(f, 'com.example.other', plist('com.example.other', ['/usr/local/bin/node', cloneBin]));
  const other = readPlist(f, 'com.example.other');
  const loaded = new Set(['bot.ouro.housesitter.heartbeat', 'bot.ouro.housesitter.copilot-resume', 'bot.ouro.housesitter.keep-awake']);

  const sha = f.publish('0.10.0');
  const lc = fakeLaunchctl(loaded);
  const r = await deploy({ name: 'housesitter', clone: f.clone, why: 'the operator asked for the update', home: f.home, uid: UID, launchctl: lc.fn });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.ref, 'v0.10.0', 'the default ref is the newest v* tag, by its numbers');
  assert.equal(liveTarget(f), r.release);
  assert.equal(path.basename(r.release), sha);

  const hb = readPlist(f, 'bot.ouro.housesitter.heartbeat');
  assert.ok(hb.includes(liveBinPath) && !hb.includes(cloneBin), 'the heartbeat now runs the live release');
  assert.ok(lc.calls.includes(`bootout gui/${UID}/bot.ouro.housesitter.heartbeat`) && lc.calls.some((c) => c.startsWith(`bootstrap gui/${UID} `) && c.includes('heartbeat.plist')));
  assert.ok(lc.calls.includes(`kickstart -k gui/${UID}/bot.ouro.housesitter.copilot-resume`), 'a KeepAlive job on the release is kicked');
  assert.ok(!lc.calls.some((c) => c.includes('keep-awake') && c.startsWith('kickstart')), 'a job that does not run this code is not restarted');
  assert.deepEqual(programArgs(readPlist(f, KEEP_AWAKE.label)), KEEP_AWAKE.program, 'a keep-awake from before it could be listed as off gets the one that can');
  assert.ok(lc.calls.includes(`bootout gui/${UID}/${KEEP_AWAKE.label}`), 'and is reloaded to run it');
  const watch = readPlist(f, 'bot.ouro.housesitter.watch-kvm.mini');
  assert.ok(watch.includes(liveBinPath) && !watch.includes(cloneBin), 'an unloaded job is rewritten, so it loads the live release');
  assert.ok(!lc.calls.some((c) => c.includes('watch-kvm') && !c.startsWith('print')), 'and nothing is reloaded for it');
  assert.equal(readPlist(f, 'com.example.other'), other, 'a job this tool does not own is untouched');

  const lc2 = fakeLaunchctl(loaded);
  const again = await deploy({ name: 'housesitter', clone: f.clone, why: 'again', home: f.home, uid: UID, launchctl: lc2.fn });
  assert.equal(again.ok, true);
  assert.equal(again.already_live, true);
  assert.ok(!lc2.calls.some((c) => c.startsWith('bootout') && c.includes('heartbeat')), 'a job already on the release is not reloaded again');
  assert.ok(!lc2.calls.some((c) => c.startsWith('bootout') && c.includes('keep-awake')), 'nor is a keep-awake that already checks the list');
  assert.equal(liveBin('/clone/bin/housesitter.mjs', { home: f.home }), liveBinPath, 'the installers write the live bin once a current link exists');
  fs.rmSync(f.base, { recursive: true, force: true });
});

test('a release that runs out of time is told apart from one that cannot start, and a slow one passes', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-check-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const check = (source, ms) => { fs.writeFileSync(path.join(dir, 'tool.mjs'), source); return checkRelease(dir, 'tool.mjs', [], ms); };
  const slow = "setTimeout(() => console.log('1.2.3'), 1500);";
  assert.deepEqual(check(slow), { ok: true, version: '1.2.3' });
  assert.match(check(slow, 200).detail, /--version ran out of time: no answer in 0\.2 seconds/);
  assert.match(check("throw new Error('no such module');").detail, /--version exited 1: [\s\S]*no such module/);
  assert.match(check("process.kill(process.pid, 'SIGKILL');").detail, /--version was ended by SIGKILL/);
});

// A git whose `archive` waits first, ahead of the real one on PATH.
function slowArchive(t, f, seconds) {
  const real = spawnSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  const bin = path.join(f.base, 'slow-git'), PATH = process.env.PATH;
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\ntrap '' TERM\n[ "$3" = archive ] && sleep ${seconds}\nexec "${real}" "$@"\n`, { mode: 0o755 });
  process.env.PATH = `${bin}:${PATH}`;
  t.after(() => { process.env.PATH = PATH; });
}
const slowInstall = (f, seconds) => {
  fs.writeFileSync(path.join(f.remote, 'package.json'), `${JSON.stringify({ name: 'fixture', version: '0.10.0', private: true, type: 'module', scripts: { preinstall: `sleep ${seconds}` } })}\n`);
  git(f.remote, ['-c', 'commit.gpgsign=false', 'commit', '-qam', 'slow install']);
  git(f.remote, ['tag', 'v0.10.0']);
};

for (const [what, failed, slow] of [
  ['git archive', 'build', slowArchive],
  ['npm install', 'npm install', (t, f, seconds) => slowInstall(f, seconds)],
]) {
  test(`a ${what} that never finishes is ended, and the log names it and how long it had`, async (t) => {
    const f = fixture();
    t.after(() => fs.rmSync(f.base, { recursive: true, force: true, maxRetries: 5 }));
    slow(t, f, 100);
    const started = Date.now();
    const r = await run(f, { stepMs: 15_000 });
    assert.ok(Date.now() - started < 90_000, 'it was not waited out');
    assert.equal(r.failed, failed, JSON.stringify(r));
    const row = JSON.parse(fs.readFileSync(path.join(f.home, 'Library', 'Logs', 'housesitter', 'deploys.jsonl'), 'utf8').trim());
    assert.match(row.detail, new RegExp(`^${what} ran out of time: not finished after 0\\.25 minutes`));
    assert.deepEqual(folders(f), [], 'the unfinished folder is gone');
  });
}

test('a failed check leaves current on the old release, and removes only the folder it just made', async () => {
  const f = fixture();
  await deploy({ name: 'housesitter', ref: 'v0.9.0', clone: f.clone, why: 'test', home: f.home, uid: UID, launchctl: fakeLaunchctl().fn });
  const before = liveTarget(f);
  f.publish('0.11.0', { broken: true });
  const lc = fakeLaunchctl();
  const r = await deploy({ name: 'housesitter', ref: 'v0.11.0', clone: f.clone, why: 'test', home: f.home, uid: UID, launchctl: lc.fn });
  assert.equal(r.ok, false);
  assert.equal(r.failed, 'check');
  assert.equal(r.removed, true);
  assert.equal(liveTarget(f), before, 'current still points at the old release');
  assert.deepEqual(folders(f), [path.basename(before)], 'only the new folder was removed');
  assert.ok(lc.calls.every((c) => c.startsWith('print')), 'launchd was not touched');
  fs.rmSync(f.base, { recursive: true, force: true });
});

test('a release whose restart-copilot --dry-run fails is refused and not swapped', async () => {
  const f = fixture();
  await deploy({ name: 'housesitter', ref: 'v0.9.0', clone: f.clone, why: 'test', home: f.home, uid: UID, launchctl: fakeLaunchctl().fn });
  const before = liveTarget(f);
  f.publish('0.11.0', { dryBroken: true });
  const lc = fakeLaunchctl();
  const r = await deploy({ name: 'housesitter', ref: 'v0.11.0', clone: f.clone, why: 'test', home: f.home, uid: UID, launchctl: lc.fn });
  assert.equal(r.ok, false);
  assert.equal(r.failed, 'check');
  assert.match(JSON.stringify(r), /restart-copilot --dry-run failed/);
  assert.equal(liveTarget(f), before);
  assert.ok(lc.calls.every((c) => c.startsWith('print')));
  fs.rmSync(f.base, { recursive: true, force: true });
});

test('a release whose dry run only says it cannot reach the app menu from here is deployed, as from a launchd job', async () => {
  const f = fixture();
  f.publish('0.11.0', { dryNoMenu: true });
  const r = await deploy({ name: 'housesitter', ref: 'v0.11.0', clone: f.clone, why: 'test', home: f.home, uid: UID, launchctl: fakeLaunchctl().fn });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.version, '0.11.0');
  fs.rmSync(f.base, { recursive: true, force: true });
});

test('older releases beyond the three newest are pruned, and the live one is kept', async () => {
  const f = fixture();
  const shas = [];
  for (const v of ['0.9.0', '0.10.0', '0.11.0', '0.12.0']) {
    if (v !== '0.9.0') shas.push(f.publish(v)); else shas.push(git(f.remote, ['rev-parse', 'HEAD']).slice(0, 12));
    const r = await deploy({ name: 'housesitter', ref: `v${v}`, clone: f.clone, why: 'test', home: f.home, uid: UID, launchctl: fakeLaunchctl().fn });
    assert.equal(r.ok, true, JSON.stringify(r));
  }
  assert.deepEqual(folders(f), shas.slice(-3).sort(), 'the three newest releases are kept');
  assert.equal(path.basename(liveTarget(f)), shas.at(-1));
  fs.rmSync(f.base, { recursive: true, force: true });
});

function fourInstalled(f, name) {
  const root = path.join(releasesRoot(f.home), name);
  const shas = ['a', 'b', 'c', 'd'].map((c) => c.repeat(12));
  for (const [i, sha] of shas.entries()) {
    const dir = path.join(root, sha);
    fs.cpSync(path.join(f.clone, 'bin'), path.join(dir, 'bin'), { recursive: true });
    fs.copyFileSync(path.join(f.clone, 'package.json'), path.join(dir, 'package.json'));
    fs.writeFileSync(path.join(dir, '.housesitter-release.json'), `${sha[0].repeat(40)}\n`);
    fs.utimesSync(dir, i + 1, i + 1);
  }
  fs.symlinkSync(path.join(root, shas.at(-1)), currentLink(name, f.home));
  return shas;
}

function writeConfig(f, text) {
  const file = path.join(f.home, '.config', 'housesitter', 'config.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

test('deploy previews and keeps every installed release of either tool on this Mac', async (t) => {
  const f = fixture();
  t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  writeConfig(f, '{"deploy":{"keep_releases":"all"}}');
  const fifth = f.publish('0.10.0');
  for (const name of ['housesitter', 'shepherd']) {
    const shas = fourInstalled(f, name);
    const opts = { name, clone: f.clone };
    const plan = await run(f, { ...opts, dry: true });
    assert.doesNotMatch(renderDeploy(plan), /would-remove/);
    assert.deepEqual(plan.pruned, []);
    assert.match(plan.steps.find((s) => s.step === 'prune').detail, /keeping all/);
    assert.deepEqual(folders(f, name), shas);
    const r = await run(f, opts);
    assert.ok(r.ok, JSON.stringify(r));
    assert.deepEqual(r.pruned, []);
    assert.deepEqual(r.kept, plan.kept);
    assert.deepEqual(folders(f, name), [...shas, fifth].sort());
    assert.equal(path.basename(liveTarget(f, name)), fifth);
  }
});

test('the README\'s first-time steps check out the newest release from a clone that is missing its tag', (t) => {
  const f = fixture();
  t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  // Release tags a copy of the tested commit, so the newest tag is beside main, not on it.
  git(f.remote, ['checkout', '-q', '--detach']);
  const newest = f.publish('0.10.0');
  git(f.remote, ['checkout', '-q', 'main']);
  const fresh = path.join(f.base, 'housesitter-new');
  git(f.base, ['clone', '-q', '--single-branch', `file://${f.remote}`, fresh]);
  assert.equal(git(fresh, ['tag', '--list']), 'v0.9.0');
  const readme = fs.readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const step = readme.match(/^3\. Get a fresh copy that knows the setting: .+$/m)[0];
  const commands = [...step.matchAll(/`(git (?!clone )[^`]+)`/g)].map((m) => m[1]);
  const r = spawnSync('sh', ['-ec', commands.join('\n')], { cwd: fresh, encoding: 'utf8', env: GIT_ENV });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(git(fresh, ['rev-parse', 'HEAD']).slice(0, 12), newest);
});

test('without the setting even a fifth release not fetched yet leaves three, as previewed', async (t) => {
  const f = fixture();
  t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  const shas = fourInstalled(f, 'housesitter');
  writeConfig(f, '{"deploy":{}}');
  const fifth = f.publish('0.10.0');
  const plan = await run(f, { dry: true });
  assert.deepEqual(plan.pruned.map((p) => p.action), ['would-remove', 'would-remove']);
  const r = await run(f);
  assert.deepEqual(r.kept, plan.kept);
  assert.deepEqual(folders(f), [...shas.slice(-2), fifth].sort());
});

test('an unreadable setting or config is reported without quoting it, keeps all five and never starts a held job', async (t) => {
  const f = fixture();
  t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  const shas = fourInstalled(f, 'housesitter');
  const label = 'bot.ouro.housesitter.beat';
  writePlist(f, label, plist(label, ['/usr/bin/node', path.join(f.clone, 'bin', 'housesitter.mjs')], { keepAlive: true }));
  const lc = fakeLaunchctl(new Set([label]));
  const opts = { launchctl: lc.fn, sleep: () => {} };
  for (const text of ['{"deploy":null}', '{"deploy":{"keep_releases":null}}', '{"deploy":{"keep_releases":"private-value"}}', '{"deploy":{"keep_release":"all"}}', '[]']) {
    writeConfig(f, text);
    const plan = await run(f, { ...opts, dry: true });
    assert.deepEqual(plan.pruned, []);
    assert.match(renderDeploy(plan), /config: .*keeping all/);
    assert.doesNotMatch(JSON.stringify(plan), /private-value/);
  }
  const file = writeConfig(f, '{"private-value":');
  const r = await run(f, opts);
  // The release is live, but its job wasn't moved: that must fail, or nobody hears of it.
  assert.equal(r.ok, false);
  assert.deepEqual(r.failing.map((x) => x.label), [label]);
  assert.match(renderDeploy(r), /cannot read .*config\.json \(invalid JSON\); keeping all/);
  assert.deepEqual(folders(f), [...shas, r.sha].sort());
  assert.equal(fs.readFileSync(file, 'utf8'), '{"private-value":');
  assert.doesNotMatch(JSON.stringify(r), /private-value/);
  fs.renameSync(file, `${file}.bad`);
  fs.symlinkSync('missing', file);
  const broken = await run(f, opts);
  assert.deepEqual(broken.pruned, []);
  assert.match(renderDeploy(broken), /cannot read .*config\.json/);
  fs.renameSync(file, `${file}.broken`);
  fs.writeFileSync(file, JSON.stringify({ deploy: { keep_releases: false }, launchd_disabled: [label] }));
  const invalid = await run(f, opts);
  assert.match(renderDeploy(invalid), /cannot read "deploy" in/);
  assert.equal(invalid.jobs[0].action, 'off');
  assert.ok(lc.calls.every((c) => c.startsWith('print')));
  assert.deepEqual(folders(f), [...shas, r.sha].sort());
});

test('repair moves the invalid copy aside and a later build never sweeps it', async (t) => {
  const f = fixture();
  t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  writeConfig(f, '{"deploy":{"keep_releases":"all"}}');
  const { sha, release } = await run(f);
  const bin = path.join('bin', 'housesitter.mjs');
  fs.writeFileSync(path.join(release, bin), 'broken copy');
  const plan = await run(f, { dry: true });
  assert.match(renderDeploy(plan), /would move the old copy .* aside/);
  assert.deepEqual(folders(f), [sha]);
  const repaired = await run(f);
  assert.ok(repaired.ok, JSON.stringify(repaired));
  const saved = path.join(f.root, folders(f).find((n) => n !== sha));
  assert.ok(renderDeploy(repaired).includes(path.join(saved, sha)));
  assert.equal(fs.readFileSync(path.join(liveTarget(f), bin), 'utf8'), binSource('0.9.0'));
  fs.utimesSync(saved, 1, 1);
  f.publish('0.10.0');
  assert.ok((await run(f)).ok);
  assert.equal(fs.readFileSync(path.join(saved, sha, bin), 'utf8'), 'broken copy');
});

test('with the setting on, a refused downgrade and an empty release folder are kept too', async (t) => {
  const f = fixture();
  t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  writeConfig(f, '{"deploy":{"keep_releases":"all"}}');
  const live = f.publish('0.10.0');
  fs.mkdirSync(path.join(f.root, live), { recursive: true });
  assert.ok((await run(f)).ok);
  const saved = folders(f).find((n) => n.startsWith('saved-'));
  assert.deepEqual(fs.readdirSync(path.join(f.root, saved)), [live]);
  // Its package.json has no version, so the refusal comes only once it is built and in place.
  f.publish('0.1.0');
  fs.writeFileSync(path.join(f.remote, 'package.json'), '{"name":"fixture","type":"module"}');
  git(f.remote, ['-c', 'commit.gpgsign=false', 'commit', '-qam', 'no version']);
  git(f.remote, ['tag', 'v0.11.0']);
  const old = git(f.remote, ['rev-parse', 'HEAD']).slice(0, 12);
  const r = await run(f);
  assert.equal(r.failed, 'downgrade');
  assert.doesNotMatch(renderDeploy(r), /removed/);
  assert.deepEqual(folders(f), [old, live, saved].sort());
});

test('a dangling link where a release goes is replaced', async (t) => {
  const f = fixture();
  t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  const sha = git(f.clone, ['rev-parse', 'v0.9.0']).slice(0, 12);
  fs.mkdirSync(f.root, { recursive: true });
  fs.symlinkSync('missing', path.join(f.root, sha));
  assert.ok((await run(f)).ok);
  assert.deepEqual(folders(f), [sha]);
});

test('a dry run that has the newest commit but not its tag does not say the hourly job would stop', async (t) => {
  const f = fixture();
  t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  const label = updaterLabel('housesitter');
  writePlist(f, label, plist(label, ['/usr/bin/true']));
  f.publish('0.10.0');
  git(f.clone, ['fetch', '-q', '--no-tags', 'origin']);
  assert.doesNotMatch(renderDeploy(await run(f, { dry: true })), /would stop looking/);
});

test('a release is a plain folder no worktree cleanup knows of; one from before that, locked in git, still prunes', async (t) => {
  const f = fixture();
  t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  // The live release as deploy built it until 0.6.129: a git worktree it had locked, with no mark.
  const old = path.join(f.root, git(f.remote, ['rev-parse', 'HEAD']).slice(0, 12));
  git(f.clone, ['worktree', 'add', '-q', '--detach', '--lock', old, 'v0.9.0']);
  fs.symlinkSync(old, currentLink('housesitter', f.home));
  fs.writeFileSync(path.join(f.root, 'history.json'), '[]');
  fs.utimesSync(old, 1, 1);
  const same = await run(f);
  assert.equal(same.already_live, true, JSON.stringify(same));
  const shas = [];
  for (const v of ['0.10.0', '0.11.0', '0.12.0']) { shas.push(f.publish(v)); assert.ok((await run(f)).ok); }
  assert.deepEqual(folders(f), [...shas].sort());
  assert.equal(git(f.clone, ['worktree', 'list']).split('\n').length, 1, 'git knows only the clone');
  assert.ok(shas.every((s) => !fs.existsSync(path.join(f.root, s, '.git'))));
  const back = await run(f, { ref: 'v0.10.0', allowDowngrade: true });
  assert.match(back.steps.find((s) => s.step === 'build').detail, /built and checked before/);
  f.publish('0.13.0');
  await run(f);
  assert.ok(folders(f).includes(shas[0]), 'the one live most recently stays, though it is the oldest version');
});

test('deploying the live release again changes nothing; one stopped after the swap is finished', async (t) => {
  const f = fixture();
  t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  const live = path.join(currentLink('housesitter', f.home), 'bin', 'housesitter.mjs');
  writePlist(f, 'bot.ouro.housesitter.apple-account', plist('bot.ouro.housesitter.apple-account', ['/usr/bin/node', live], { keepAlive: true }));
  writePlist(f, 'bot.ouro.housesitter.beat', plist('bot.ouro.housesitter.beat', ['/usr/bin/node', live], { interval: 300 }));
  const loaded = new Set(['bot.ouro.housesitter.apple-account', 'bot.ouro.housesitter.beat']);
  const first = await run(f, { launchctl: fakeLaunchctl(loaded).fn });
  assert.ok(first.ok, JSON.stringify(first));
  const inode = fs.lstatSync(currentLink('housesitter', f.home)).ino;
  const lc = fakeLaunchctl(loaded);
  const again = await run(f, { launchctl: lc.fn });
  assert.equal(again.already_live, true);
  assert.equal(again.version, '0.9.0');
  assert.match(renderDeploy(again), /is already the live release\./);
  assert.ok(lc.calls.every((c) => c.startsWith('print')), lc.calls.join('\n'));
  assert.equal(fs.lstatSync(currentLink('housesitter', f.home)).ino, inode);
});

test('a Mac without a clone gets one, and a deploy that finds nothing to do leaves no line in the log', async (t) => {
  const f = fixture();
  t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  fs.rmSync(f.clone, { recursive: true });
  await assert.rejects(run(f, { dry: true, repo: f.remote }), /no git clone at/, 'a dry run makes none');
  assert.ok((await run(f, { repo: f.remote })).ok);
  const log = path.join(f.home, 'Library', 'Logs', 'housesitter', 'deploys.jsonl');
  const lines = () => fs.readFileSync(log, 'utf8').trim().split('\n').length;
  assert.equal(lines(), 1);
  assert.equal((await run(f)).already_live, true);
  assert.equal(lines(), 1);
  f.publish('0.9.1');
  assert.equal((await run(f)).version, '0.9.1');
  assert.equal(lines(), 2);
});

test('the hourly job is never started by a deploy, and one picked by hand stops it and says how to add it again', async (t) => {
  const f = fixture();
  t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  assert.ok((await run(f)).ok);
  const label = updaterLabel('housesitter');
  const install = () => writePlist(f, label, plist(label, ['/usr/local/bin/node', path.join(currentLink('housesitter', f.home), 'bin', 'housesitter.mjs'), 'deploy', 'housesitter'], { interval: 3600 }));
  install();
  f.publish('0.10.0');
  const lc = fakeLaunchctl(new Set([label]));
  assert.ok((await run(f, { launchctl: lc.fn })).ok);
  assert.ok(!lc.calls.some((c) => c.includes(label) && !c.startsWith('print')), 'a newest-release deploy leaves the job alone');

  const plan = await run(f, { ref: 'v0.9.0', allowDowngrade: true, dry: true, launchctl: lc.fn });
  assert.match(plan.steps.find((s) => s.step === 'updater').detail, /would stop/);
  assert.ok(fs.existsSync(path.join(f.agents, `${label}.plist`)));
  const back = await run(f, { ref: 'v0.9.0', allowDowngrade: true, launchctl: lc.fn });
  assert.equal(back.version, '0.9.0');
  assert.match(back.steps.find((s) => s.step === 'updater').detail, /To start again: housesitter deploy housesitter --install/);
  assert.ok(lc.calls.includes(`bootout gui/${UID}/${label}`));
  assert.ok(!fs.existsSync(path.join(f.agents, `${label}.plist`)));
});

test('going back to a release without the memory job removes it, and a release with it keeps it', async (t) => {
  const f = fixture(), label = 'bot.ouro.housesitter.memory';
  t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  fs.mkdirSync(path.join(f.remote, 'src'));
  fs.writeFileSync(path.join(f.remote, 'src', 'memory.mjs'), "if (process.argv[2] === '--watch') setInterval(() => {}, 1000);\n");
  f.publish('0.10.0');
  writePlist(f, label, plist(label, ['/usr/local/bin/node', path.join(currentLink('housesitter', f.home), 'src', 'memory.mjs'), '--watch', '/state'], { keepAlive: true }));
  const lc = fakeLaunchctl(new Set([label]));
  assert.ok((await run(f, { launchctl: lc.fn })).ok);
  assert.ok(fs.existsSync(path.join(f.agents, `${label}.plist`)));
  const back = await run(f, { ref: 'v0.9.0', allowDowngrade: true, launchctl: lc.fn });
  assert.equal(back.ok, true, JSON.stringify(back));
  assert.equal(back.jobs.find((j) => j.label === label).action, 'removed');
  assert.ok(lc.calls.includes(`bootout gui/${UID}/${label}`) && !fs.existsSync(path.join(f.agents, `${label}.plist`)));
});

test('choosing to stay on the live release is remembered, and following the newest again forgets it', async (t) => {
  const f = fixture();
  t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  const picked = () => pickedByHand('housesitter', f.home);
  assert.ok((await run(f)).ok);
  assert.equal(picked(), false);
  f.publish('0.10.0');
  assert.equal((await run(f, { ref: 'v0.9.0' })).already_live, true);
  assert.equal(picked(), true);
  assert.ok((await run(f)).ok);
  assert.equal(picked(), false);
});

test('a newer live build is kept without building the older release first', async (t) => {
  const f = fixture();
  t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  f.publish('0.10.0');
  assert.ok((await run(f)).ok);
  const log = fs.readFileSync(path.join(f.home, 'Library', 'Logs', 'housesitter', 'deploys.jsonl'), 'utf8');
  const r = await run(f, { ref: 'v0.9.0' });
  assert.equal(r.failed, 'downgrade');
  assert.ok(!r.steps.some((s) => s.step === 'build'));
  assert.equal(fs.readFileSync(path.join(f.home, 'Library', 'Logs', 'housesitter', 'deploys.jsonl'), 'utf8'), log);
});

test('deploy --install needs a live release, and its dry run writes no job', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-deploy-install-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const cli = (...args) => spawnSync(process.execPath, [fileURLToPath(new URL('../bin/housesitter.mjs', import.meta.url)), 'deploy', 'housesitter', ...args, '--dry-run', '--why', 'a test'], { encoding: 'utf8', env: { ...process.env, HOME: home, HOUSESITTER_CONFIG: path.join(home, 'config.json') } });
  const none = cli('--install');
  assert.notEqual(none.status, 0);
  assert.match(none.stderr, /there is none yet/);
  const bin = path.join(currentLink('housesitter', home), 'bin', 'housesitter.mjs');
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, '');
  const preview = cli('--install');
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /would write and load .*bot\.ouro\.housesitter\.deploy-housesitter\.plist/);
  assert.match(JSON.parse(cli('--install', '--json').stdout).text, /<key>ProcessType<\/key>\s*<string>Interactive</);
  assert.match(cli('--install', '--ref', 'main').stderr, /takes no --ref/);
  assert.match(cli('--uninstall').stdout, /would unload and remove/);
  assert.ok(!fs.existsSync(path.join(home, 'Library', 'LaunchAgents')));
});

test('a deploy stopped part way through its jobs is finished by the next one', async (t) => {
  const f = fixture();
  t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  assert.ok((await run(f)).ok);
  f.publish('0.10.0');
  const clone = path.join(f.clone, 'bin', 'housesitter.mjs'), live = path.join(currentLink('housesitter', f.home), 'bin', 'housesitter.mjs');
  const [taken, stale, kept, timed] = ['taken', 'stale', 'apple-account', 'timed'].map((n) => `bot.ouro.housesitter.${n}`);
  writePlist(f, taken, plist(taken, ['/usr/bin/node', clone], { interval: 60 }));
  writePlist(f, stale, plist(stale, ['/usr/bin/node', clone], { interval: 60 }));
  writePlist(f, kept, plist(kept, ['/usr/bin/node', live], { keepAlive: true }));
  writePlist(f, timed, plist(timed, ['/usr/bin/node', live], { interval: 60 }));
  const loaded = new Set([taken, stale, kept, timed]);
  const opts = { argv: { [stale]: ['/usr/bin/node', clone] } };
  // Killed while it reloads the first job: the job is out, and not back in.
  const dies = statefulLaunchctl(loaded, {}, opts);
  await assert.rejects(run(f, { launchctl: (a) => { if (a[0] === 'bootstrap') throw new Error('killed'); return dies.fn(a); } }), /killed/);
  writePlist(f, stale, plist(stale, ['/usr/bin/node', live], { interval: 60 })); // and another killed after the rewrite, before the reload
  loaded.delete(taken); loaded.add(stale);
  const lc = statefulLaunchctl(loaded, {}, opts);
  const r = await run(f, { launchctl: lc.fn, sleep: () => {} });
  assert.ok(r.ok && r.already_live, JSON.stringify(r));
  assert.deepEqual(lc.calls.filter((c) => c.startsWith('bootstrap')).map((c) => path.basename(c, '.plist')).sort(), [stale, taken]);
  assert.ok(lc.calls.includes(`kickstart -k gui/${UID}/${kept}`) && lc.calls.includes(`kickstart gui/${UID}/${timed}`));
  assert.deepEqual(fs.readdirSync(path.join(f.root, '.jobs')), [], 'nothing is left to do');
  // A note another version left is cleared once the job has run, not found again by every deploy.
  fs.writeFileSync(path.join(f.root, '.jobs', kept), 'another version');
  const once = statefulLaunchctl(loaded), twice = statefulLaunchctl(loaded);
  await run(f, { launchctl: once.fn, sleep: () => {} });
  await run(f, { launchctl: twice.fn, sleep: () => {} });
  assert.deepEqual([once, twice].map((x) => x.calls.filter((c) => c.startsWith('kickstart -k')).length), [1, 0]);
  // One switched off on purpose stays off, loaded or not, and a dry run keeps its note.
  const note = path.join(f.root, '.jobs', taken);
  fs.writeFileSync(note, 'x');
  loaded.delete(taken);
  await run(f, { dry: true, launchctl: statefulLaunchctl(loaded, {}, { disabled: [taken] }).fn });
  assert.ok(fs.existsSync(note));
  f.publish('0.11.0');
  const still = statefulLaunchctl(loaded, {}, { exits: { [stale]: 1 } });
  const green = await run(f, { launchctl: still.fn, held: [stale, kept], sleep: () => {} });
  assert.ok(green.ok, JSON.stringify(green));
  assert.ok(!still.calls.some((c) => c.startsWith('kickstart') && (c.endsWith(stale) || c.endsWith(kept))));
  fs.writeFileSync(note, 'x');
  loaded.delete(taken);
  const off = statefulLaunchctl(loaded, {}, { disabled: [taken] });
  assert.ok((await run(f, { launchctl: off.fn })).ok);
  assert.ok(!off.calls.some((c) => c.startsWith('bootstrap')));
});

test('a deploy stopped while it gives keep-awake its new program is finished by the next one', async (t) => {
  const f = fixture();
  t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  assert.ok((await run(f)).ok);
  const { label } = KEEP_AWAKE, loaded = new Set([label]);
  writePlist(f, label, plist(label, ['/usr/bin/caffeinate', '-imsu'], { keepAlive: true }));
  const dies = statefulLaunchctl(loaded);
  await assert.rejects(run(f, { launchctl: (a) => { if (a[0] === 'bootstrap') throw new Error('killed'); return dies.fn(a); } }), /killed/);
  assert.ok(!loaded.has(label));
  const r = await run(f, { launchctl: statefulLaunchctl(loaded).fn, sleep: () => {} });
  assert.ok(r.ok && loaded.has(label), JSON.stringify(r));
  // With nothing left to finish, one somebody unloaded stays unloaded.
  loaded.delete(label);
  await run(f, { launchctl: statefulLaunchctl(loaded).fn, sleep: () => {} });
  assert.ok(!loaded.has(label));
});

test("an update makes an installed build-sweep's job Interactive once, finishes that after being stopped, and leaves an unloaded one unloaded", async (t) => {
  const f = fixture(), label = 'bot.ouro.housesitter.build-sweep', other = 'bot.ouro.housesitter.timed', live = path.join(currentLink('housesitter', f.home), 'bin', 'housesitter.mjs');
  t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  assert.ok((await run(f)).ok);
  const types = () => readPlist(f, label).match(/<key>ProcessType<\/key>\s*<string>\w+</g) || [], old = plist(label, ['/usr/bin/node', live], { interval: 600 });
  // launchd keeps the class a job was loaded with until it is loaded again.
  const launchd = (loaded, dies = false) => {
    const lc = statefulLaunchctl(loaded);
    return { calls: lc.calls, fn: (a) => {
      if (dies === a[0]) throw new Error('killed');
      if (dies === 'lingers' && a[0] === 'bootout') return { code: 0, stdout: '', stderr: '' };
      if (dies === 'lingers' && a[0] === 'bootstrap') return { code: 5, stdout: '', stderr: 'Bootstrap failed: 5' };
      const r = lc.fn(a);
      if (a[0] === 'bootstrap') launchd.type = types().length ? 'interactive (4)' : 'daemon (3)';
      return a[0] === 'print' && a[1].endsWith(label) ? { ...r, stdout: `${r.stdout.slice(0, -1)}\tspawn type = ${launchd.type}\n}` } : r;
    } };
  };
  launchd.type = 'daemon (3)';
  const changed = (lc) => lc.calls.filter((c) => /^(bootout|bootstrap|kickstart)/.test(c));
  writePlist(f, label, old); writePlist(f, other, plist(other, ['/usr/bin/node', live], { interval: 600 }));

  // Nothing new to install, and the deploy is stopped once the file is written.
  const loaded = new Set([label, other]);
  await assert.rejects(run(f, { launchctl: launchd(loaded, 'bootout').fn, sleep: () => {} }), /killed/);
  assert.equal(types().length, 1); assert.equal(launchd.type, 'daemon (3)');
  assert.ok((await run(f, { launchctl: launchd(loaded).fn, sleep: () => {} })).ok);
  assert.equal(launchd.type, 'interactive (4)'); assert.ok(loaded.has(label));
  assert.deepEqual(programArgs(readPlist(f, label)), ['/usr/bin/node', live]); assert.match(readPlist(f, label), /<\/dict>\n<\/plist>\n$/);
  assert.doesNotMatch(readPlist(f, other), /ProcessType/, 'only the sweep');
  const again = launchd(loaded);
  await run(f, { launchctl: again.fn, sleep: () => {} });
  assert.equal(types().length, 1); assert.deepEqual(changed(again), [], 'the next one has nothing to do');

  // Stopped after it was taken out, or its last run was still ending when it should have gone back: the next deploy puts it back.
  for (const how of ['bootstrap', 'lingers']) {
    writePlist(f, label, old); launchd.type = 'daemon (3)'; loaded.add(label);
    const cut = run(f, { launchctl: launchd(loaded, how).fn, sleep: () => {} });
    if (how === 'bootstrap') await assert.rejects(cut, /killed/); else assert.equal((await cut).failed, 'reload');
    loaded.delete(label);
    assert.ok((await run(f, { launchctl: launchd(loaded).fn, sleep: () => {} })).ok);
    assert.ok(loaded.has(label), how); assert.equal(launchd.type, 'interactive (4)');
    assert.deepEqual(fs.readdirSync(path.join(f.root, '.jobs')), [], how);
  }
  // One that comes back some other way after a failed reload is done with: nothing starts it again, and unloaded by hand it stays so.
  writePlist(f, label, old); launchd.type = 'daemon (3)';
  assert.equal((await run(f, { launchctl: launchd(loaded, 'lingers').fn, sleep: () => {} })).failed, 'reload');
  launchd.type = 'interactive (4)';
  await run(f, { launchctl: launchd(loaded).fn, sleep: () => {} });
  assert.deepEqual(fs.readdirSync(path.join(f.root, '.jobs')), []);
  const quiet = launchd(loaded); await run(f, { launchctl: quiet.fn, sleep: () => {} }); assert.deepEqual(changed(quiet), []);
  loaded.delete(label); await run(f, { launchctl: launchd(loaded).fn, sleep: () => {} }); assert.ok(!loaded.has(label));
  // Taken out by a stopped deploy, then switched off: it goes back only once it is allowed.
  writePlist(f, label, old); launchd.type = 'daemon (3)'; loaded.add(label);
  await assert.rejects(run(f, { launchctl: launchd(loaded, 'bootstrap').fn, sleep: () => {} }), /killed/);
  await run(f, { launchctl: launchd(loaded).fn, held: [label], sleep: () => {} }); assert.ok(!loaded.has(label));
  await run(f, { launchctl: launchd(loaded).fn, held: [], sleep: () => {} }); assert.ok(loaded.has(label));
  // Switched off when its file got the class, and allowed again.
  writePlist(f, label, old); launchd.type = 'daemon (3)';
  await run(f, { launchctl: launchd(loaded).fn, held: [label], sleep: () => {} });
  assert.equal(launchd.type, 'daemon (3)');
  await run(f, { launchctl: launchd(loaded).fn, held: [], sleep: () => {} });
  assert.equal(launchd.type, 'interactive (4)');

  // A class somebody chose stays, and a sweep somebody unloaded is not started again.
  writePlist(f, label, old.replace('</dict>', '<key>ProcessType</key><string>Background</string></dict>'));
  await run(f, { launchctl: launchd(loaded).fn, sleep: () => {} });
  assert.match(types().join(), /Background/);
  writePlist(f, label, old); loaded.delete(label);
  const off = launchd(loaded);
  await run(f, { launchctl: off.fn, sleep: () => {} });
  assert.match(types().join(), /Interactive/); assert.ok(!loaded.has(label)); assert.deepEqual(changed(off).filter((c) => c.includes('build-sweep')), []);
});

// launchctl for jobs that keep the class they were loaded with until they are loaded again. `running` says which are in a run.
function classedLaunchctl(f, labels, running = () => false) {
  const lc = statefulLaunchctl(new Set(labels)), type = Object.fromEntries(labels.map((l) => [l, 'daemon (3)']));
  return { calls: lc.calls, loaded: lc.loaded, type, changed: () => lc.calls.filter((c) => /^(bootout|bootstrap|kickstart)/.test(c)), fn: (a) => {
    const r = lc.fn(a), label = labels.find((l) => a.some((x) => x.endsWith(l) || x.endsWith(`${l}.plist`)));
    if (a[0] === 'bootstrap' && r.code === 0 && label) type[label] = /<string>Interactive</.test(readPlist(f, label)) ? 'interactive (4)' : 'daemon (3)';
    if (a[0] !== 'print' || !label || r.code !== 0) return r;
    return { ...r, stdout: `${r.stdout.replace(/state = .*/, `state = ${running(label) ? 'running' : 'not running'}`).slice(0, -1)}\tspawn type = ${type[label]}\n}` };
  } };
}

test('an update makes the disk prune and the plugin check Interactive too, and no job that was not slow', async (t) => {
  const f = fixture(), live = path.join(currentLink('housesitter', f.home), 'bin', 'housesitter.mjs');
  t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  assert.ok((await run(f)).ok);
  const slow = ['disk-prune', 'plugin-update-restart'].map((n) => `bot.ouro.housesitter.${n}`), other = 'bot.ouro.housesitter.timed', labels = [...slow, other];
  for (const l of labels) writePlist(f, l, plist(l, ['/usr/bin/node', live], { interval: 600 }));
  const lc = classedLaunchctl(f, labels);
  assert.ok((await run(f, { launchctl: lc.fn, sleep: () => {} })).ok);
  assert.deepEqual(labels.map((l) => lc.type[l]), ['interactive (4)', 'interactive (4)', 'daemon (3)']);
  assert.deepEqual([...lc.loaded].sort(), [...labels].sort());
});

const HOUSE = updaterLabel('housesitter'), SHEP = updaterLabel('shepherd');
const oldUpdater = (l) => plist(l, ['/usr/bin/node', '/live/housesitter.mjs', 'deploy'], { interval: 3600 });

test('an update makes the hourly job that runs it Interactive once its run has ended, with or without the other one', async (t) => {
  const f = fixture();
  t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  assert.ok((await run(f)).ok);
  const asked = [], afterwards = (x) => asked.push(x);
  for (const labels of [[HOUSE], [HOUSE, SHEP]]) {
    for (const l of labels) writePlist(f, l, oldUpdater(l));
    asked.length = 0;
    let running = true, parent = true, looks = 0;
    const lc = classedLaunchctl(f, labels, (l) => l === HOUSE && running);
    const dry = await run(f, { launchctl: lc.fn, dry: true, afterwards });
    assert.equal(dry.jobs.find((j) => j.label === HOUSE).action, 'would-reload');
    assert.deepEqual(asked, []); assert.equal(readPlist(f, HOUSE), oldUpdater(HOUSE));

    assert.ok((await run(f, { launchctl: lc.fn, afterwards })).ok);
    assert.deepEqual(asked.map((x) => x.labels), [[HOUSE]]);
    assert.deepEqual(lc.changed(), [], 'a deploy that reloads its own job ends itself');
    reloadUpdaters({ ...asked[0], launchctl: lc.fn, parentAlive: () => parent, sleep: () => {
      if (parent || running) assert.deepEqual(lc.changed(), []);
      if (++looks === 3) parent = false;
      if (looks === 6) running = false;
    } });
    assert.equal(lc.type[HOUSE], 'interactive (4)'); assert.ok(lc.loaded.has(HOUSE));
    assert.equal(lc.changed().filter((c) => c.startsWith('bootout')).length, 1);
    await run(f, { launchctl: lc.fn, afterwards });
    assert.equal(asked.length, 1, 'once');
  }

  // One that never stops is left for the next hour, and a class somebody chose stays.
  writePlist(f, HOUSE, oldUpdater(HOUSE));
  const busy = classedLaunchctl(f, [HOUSE], () => true);
  let slept = 0;
  reloadUpdaters({ home: f.home, uid: UID, labels: [HOUSE], launchctl: busy.fn, sleep: (ms) => { slept += ms; }, wait: 10000 });
  assert.equal(slept, 10000);
  assert.deepEqual(busy.changed(), []);
  asked.length = 0;
  writePlist(f, HOUSE, oldUpdater(HOUSE).replace('</dict>', '<key>ProcessType</key><string>Background</string></dict>'));
  await run(f, { launchctl: classedLaunchctl(f, [HOUSE]).fn, afterwards });
  assert.deepEqual(asked, []); assert.doesNotMatch(readPlist(f, HOUSE), /Interactive/);
});

test("what a person did to an hourly updater while its reload waited holds", (t) => {
  const f = fixture(), config = path.join(f.home, '.config', 'housesitter', 'config.json'), before = process.env.HOUSESITTER_CONFIG;
  delete process.env.HOUSESITTER_CONFIG;
  t.after(() => { if (before !== undefined) process.env.HOUSESITTER_CONFIG = before; fs.rmSync(f.base, { recursive: true, force: true }); });
  fs.mkdirSync(path.dirname(config), { recursive: true }); fs.mkdirSync(releasesRoot(f.home), { recursive: true });
  const ready = oldUpdater(HOUSE).replace('</dict>', '<key>ProcessType</key><string>Interactive</string></dict>');
  let off = false;
  for (const [what, act] of Object.entries({
    unloaded: (lc) => lc.loaded.delete(HOUSE),
    removed: (lc) => { lc.loaded.delete(HOUSE); fs.rmSync(path.join(f.agents, `${HOUSE}.plist`)); },
    disabled: () => { off = true; },
    listed: () => fs.writeFileSync(config, JSON.stringify({ launchd_disabled: [HOUSE] })),
  })) {
    fs.rmSync(config, { force: true }); off = false; writePlist(f, HOUSE, ready);
    let looks = 0;
    const lc = classedLaunchctl(f, [HOUSE], () => looks < 3);
    const launchctl = (a) => (a[0] === 'print-disabled' ? { code: 0, stdout: off ? `\t"${HOUSE}" => disabled\n` : '', stderr: '' } : lc.fn(a));
    reloadUpdaters({ home: f.home, uid: UID, labels: [HOUSE], launchctl, sleep: () => { if (++looks === 3) act(lc); } });
    assert.ok(looks >= 3); assert.deepEqual(lc.changed(), [], what);
  }
});

test("the next deploy of either tool puts back an updater that a stopped reload left out", async (t) => {
  const f = fixture();
  t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  assert.ok((await run(f)).ok);
  // Its own job after a stopped deploy by hand, then the other tool's.
  for (const cut of [HOUSE, SHEP]) {
    for (const l of [HOUSE, SHEP]) writePlist(f, l, oldUpdater(l).replace('</dict>', '<key>ProcessType</key><string>Interactive</string></dict>'));
    const lc = classedLaunchctl(f, [HOUSE, SHEP]);
    lc.type[cut === HOUSE ? SHEP : HOUSE] = 'interactive (4)';
    const reload = (x, fn = lc.fn) => reloadUpdaters({ home: f.home, uid: UID, launchctl: fn, sleep: () => {}, ...x });
    assert.throws(() => reload({ labels: [cut] }, (a) => { if (a[0] === 'bootstrap') throw new Error('killed'); return lc.fn(a); }), /killed/);
    assert.ok(!lc.loaded.has(cut));
    const go = (more) => run(f, { launchctl: lc.fn, sleep: () => {}, afterwards: reload, ...more });
    await go({ held: [cut] });
    assert.ok(!lc.loaded.has(cut), 'switched off meanwhile');
    await go();
    assert.ok(lc.loaded.has(cut)); assert.equal(lc.type[cut], 'interactive (4)');
    lc.loaded.delete(cut);
    await go();
    assert.ok(!lc.loaded.has(cut), 'unloaded by hand');
  }
});

const asReady = (l) => oldUpdater(l).replace('</dict>', '<key>ProcessType</key><string>Interactive</string></dict>');

test('an updater launchd will not load again is in the deploy log with the command that loads it, unless it loads in the end', (t) => {
  for (const refusals of [Infinity, 4]) {
    const f = fixture(), log = path.join(f.home, 'Library', 'Logs', 'housesitter', 'deploys.jsonl');
    t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
    fs.mkdirSync(releasesRoot(f.home), { recursive: true }); writePlist(f, HOUSE, asReady(HOUSE));
    const lc = classedLaunchctl(f, [HOUSE]);
    let tries = 0, slept = 0;
    reloadUpdaters({ home: f.home, uid: UID, labels: [HOUSE], sleep: (ms) => { slept += ms; }, launchctl: (a) => (a[0] === 'bootstrap' && ++tries <= refusals ? { code: 5, stdout: '', stderr: 'Input/output error' } : lc.fn(a)) });
    assert.ok(slept <= 62 * 60_000, `${slept}`);
    assert.equal(lc.loaded.has(HOUSE), refusals === 4); assert.equal(fs.existsSync(log), refusals === Infinity);
    if (refusals === 4) continue;
    const row = JSON.parse(fs.readFileSync(log, 'utf8'));
    assert.match(row.error, /Input\/output error/); assert.match(row.unloaded[0].command, /^launchctl bootstrap gui\/\d+ .*deploy-housesitter\.plist$/);
  }
});

test('two reloads at once take an updater out once', (t) => {
  const f = fixture(), note = path.join(releasesRoot(f.home), `.reloading-${HOUSE}`);
  t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  fs.mkdirSync(releasesRoot(f.home), { recursive: true }); writePlist(f, HOUSE, asReady(HOUSE));
  const lc = classedLaunchctl(f, [HOUSE]), go = (o) => reloadUpdaters({ home: f.home, uid: UID, labels: [HOUSE], sleep: () => {}, launchctl: lc.fn, ...o });
  // The other one's note, by a process that is alive.
  fs.writeFileSync(note, String(process.ppid));
  go({ wait: 10000 });
  assert.deepEqual(lc.changed(), []); assert.ok(fs.existsSync(note));
  // It finishes between this one's look and its own note.
  fs.rmSync(note);
  let looks = 0;
  go({ launchctl: (a) => { if (a[0] === 'print' && fs.existsSync(note) && !looks++) lc.type[HOUSE] = 'interactive (4)'; return lc.fn(a); } });
  assert.ok(looks); assert.deepEqual(lc.changed(), []); assert.ok(!fs.existsSync(note));
  // It takes its note while this one looks: this one leaves both alone until it is done.
  lc.type[HOUSE] = 'daemon (3)'; looks = 0;
  go({ launchctl: (a) => { const seen = lc.fn(a); if (a[0] === 'print' && !looks++) fs.writeFileSync(note, String(process.ppid)); return seen; },
    sleep: () => { assert.equal(fs.readFileSync(note, 'utf8'), String(process.ppid)); lc.type[HOUSE] = 'interactive (4)'; fs.rmSync(note); } });
  assert.deepEqual(lc.changed(), []);
  // The same, but it is stopped after its bootout: this one puts the updater back.
  lc.type[HOUSE] = 'daemon (3)'; looks = 0;
  go({ launchctl: (a) => {
    const seen = lc.fn(a);
    if (a[0] === 'print' && !looks++) assert.throws(() => go({ pid: 2 ** 30, launchctl: (x) => { if (x[0] === 'bootstrap') throw new Error('killed'); return lc.fn(x); } }), /killed/);
    return seen;
  } });
  assert.ok(lc.loaded.has(HOUSE)); assert.equal(lc.type[HOUSE], 'interactive (4)'); assert.ok(!fs.existsSync(note));
  // It was stopped long ago, and its pid is somebody else's now.
  lc.loaded.delete(HOUSE); fs.writeFileSync(note, String(process.ppid)); fs.utimesSync(note, 1, 1);
  go();
  assert.ok(lc.loaded.has(HOUSE)); assert.ok(!fs.existsSync(note));
});

test('a deploy keeps the note of a reload that was stopped while the deploy looked', async (t) => {
  const f = fixture(), note = path.join(releasesRoot(f.home), `.reloading-${HOUSE}`), pid = 2 ** 30;
  let alive = true;
  const kill = process.kill.bind(process);
  t.mock.method(process, 'kill', (p, sig) => { if (p !== pid) return kill(p, sig); if (!alive) throw Object.assign(new Error('gone'), { code: 'ESRCH' }); return true; });
  t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  assert.ok((await run(f)).ok);
  writePlist(f, HOUSE, asReady(HOUSE)); fs.writeFileSync(note, String(pid));
  const lc = classedLaunchctl(f, [HOUSE]);
  let looks = 0;
  await run(f, { launchctl: (a) => {
    const seen = lc.fn(a);
    if (a[0] === 'print' && a[1].endsWith(HOUSE) && !looks++) { lc.loaded.delete(HOUSE); alive = false; }
    return seen;
  } });
  assert.ok(looks); assert.ok(fs.existsSync(note));
  await run(f, { launchctl: lc.fn, afterwards: (x) => reloadUpdaters({ ...x, launchctl: lc.fn, sleep: () => {} }) });
  assert.ok(lc.loaded.has(HOUSE)); assert.ok(!fs.existsSync(note));
});

test('the reload a deploy starts is a process of its own that waits for that deploy to end', async (t) => {
  const f = fixture(), calls = path.join(f.base, 'calls'), stand = path.join(f.base, 'launchctl.mjs'), parent = path.join(f.base, 'parent.mjs');
  t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  assert.ok((await run(f)).ok);
  writePlist(f, HOUSE, oldUpdater(HOUSE)); fs.writeFileSync(calls, '');
  fs.writeFileSync(stand, `import cp from 'node:child_process'; import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
const real = cp.spawnSync;
cp.spawnSync = (cmd, args, o) => {
  if (cmd !== '/bin/launchctl') return real(cmd, args, o);
  const last = fs.readFileSync(${JSON.stringify(calls)}, 'utf8').trim().split('\\n').at(-1);
  if (/^boot/.test(args[0])) fs.appendFileSync(${JSON.stringify(calls)}, args.join(' ') + '\\n');
  if (args[0] === 'print' && last.startsWith('bootout')) return { status: 113, stdout: '', stderr: '' };
  return { status: 0, stderr: '', stdout: args[0] === 'print' ? args[1] + ' = {\\n\\tstate = not running\\n\\tspawn type = ' + (last ? 'interactive (4)' : 'daemon (3)') + '\\n}' : '' };
};
syncBuiltinESMExports();`);
  fs.writeFileSync(parent, `import { deploy } from ${JSON.stringify(new URL('../src/deploy.mjs', import.meta.url).href)};
const r = await deploy({ name: 'housesitter', why: 'test', home: ${JSON.stringify(f.home)}, uid: ${UID} });
console.log(JSON.stringify(r.jobs)); setInterval(() => {}, 1000);`);
  const p = spawn(process.execPath, [parent], { env: { ...process.env, NODE_OPTIONS: `--import=${pathToFileURL(stand).href}` }, stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => p.kill('SIGKILL'));
  const wait = (ms) => new Promise((ok) => setTimeout(ok, ms)), said = () => fs.readFileSync(calls, 'utf8');
  assert.match(await new Promise((ok) => p.stdout.once('data', (d) => ok(String(d)))), /reload-later/);
  await wait(4000);
  assert.equal(said(), '', 'the deploy is still running');
  p.kill('SIGKILL');
  for (let i = 0; i < 300 && !said().includes('bootstrap'); i++) await wait(100);
  assert.deepEqual(said().trim().split('\n'), [`bootout gui/${UID}/${HOUSE}`, `bootstrap gui/${UID} ${path.join(f.agents, `${HOUSE}.plist`)}`]);
});

test('no deploy loads a disk cleaner that is not loaded, even one whose last run on a release failed', async (t) => {
  const f = fixture();
  t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  assert.ok((await run(f)).ok);
  const labels = ['build-sweep', 'disk-prune', 'timed'].map((n) => `bot.ouro.housesitter.${n}`), timed = labels[2];
  for (const l of labels) writePlist(f, l, plist(l, ['/usr/bin/node', path.join(f.clone, 'bin', 'housesitter.mjs')], { interval: 600 }));
  f.publish('0.10.0');
  const failing = statefulLaunchctl(new Set(labels), {}, { exits: Object.fromEntries(labels.map((l) => [l, 1])) });
  assert.ok(!(await run(f, { launchctl: failing.fn, sleep: () => {} })).ok);
  assert.deepEqual(fs.readdirSync(path.join(f.root, '.jobs')).sort(), [...labels].sort());
  // Somebody unloads all three. The next hourly deploy and the next release put back only the job that deletes nothing.
  for (const v of [null, '0.11.0']) {
    if (v) f.publish(v);
    const lc = statefulLaunchctl(new Set());
    await run(f, { launchctl: lc.fn, sleep: () => {} });
    const changed = lc.calls.filter((c) => !c.startsWith('print'));
    assert.ok(changed.every((c) => c.includes(timed)), changed.join('\n'));
    if (!v) assert.ok(changed.some((c) => c.startsWith('bootstrap')), 'the stand-in does load a job that is put back');
  }
});

test('a rollback is not removed by a newer deploy that finishes at the same moment', async (t) => {
  const f = fixture();
  t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  for (const v of ['0.9.0', '0.10.0', '0.11.0']) { if (v !== '0.9.0') f.publish(v); assert.ok((await run(f)).ok); }
  f.publish('0.12.0');
  writePlist(f, 'bot.ouro.housesitter.beat', plist('bot.ouro.housesitter.beat', ['/usr/bin/node', path.join(currentLink('housesitter', f.home), 'bin', 'housesitter.mjs')], { interval: 60 }));
  let newer;
  const back = await run(f, { ref: 'v0.9.0', allowDowngrade: true, launchctl: (a) => { newer ??= run(f); return { code: 1, stdout: '', stderr: '' }; } });
  assert.ok((await newer).ok && back.ok, JSON.stringify(back));
  assert.ok(fs.existsSync(path.join(liveTarget(f), 'bin', 'housesitter.mjs')), 'current is never left pointing at nothing');
});

test('a refused downgrade leaves no folder, and the release live until now is never removed', async (t) => {
  const f = fixture();
  t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  for (const v of ['0.10.0', '0.11.0', '0.12.0', '0.13.0']) f.publish(v);
  await run(f, { ref: 'v0.12.0' });
  const before = path.basename(liveTarget(f));
  for (const v of ['0.10.0', '0.11.0']) assert.equal((await run(f, { ref: `v${v}` })).failed, 'downgrade');
  assert.deepEqual(folders(f), [before]);
  // The live folder is gone: what the log says was live still counts.
  fs.rmSync(liveTarget(f), { recursive: true });
  assert.equal((await run(f, { ref: 'v0.10.0' })).failed, 'downgrade');
  assert.ok((await run(f, { ref: 'v0.12.0' })).ok);
  fs.utimesSync(liveTarget(f), 1, 1);
  for (const n of ['aaaaaaaaaaaa', 'bbbbbbbbbbbb']) fs.mkdirSync(path.join(f.root, n));
  const r = await run(f);
  assert.ok(r.kept.includes(before) && folders(f).includes(before) && folders(f).length === 3, JSON.stringify(r.kept));
});

test('a moved tag is followed, and a lost source file is noticed though the bin still answers', async (t) => {
  const f = fixture();
  t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  assert.ok((await run(f)).ok);
  const sha = f.publish('0.10.0');
  git(f.remote, ['tag', '-f', 'v0.9.0']);
  const r = await run(f);
  assert.equal(r.sha, sha);
  fs.rmSync(path.join(liveTarget(f), 'bin', 'shepherd.mjs'));
  assert.equal((await run(f)).already_live, undefined);
  assert.ok(fs.existsSync(path.join(liveTarget(f), 'bin', 'shepherd.mjs')));
});

test('a half-written release is built again, and what a stopped deploy left behind goes after a day', async (t) => {
  const f = fixture();
  t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  const dir = path.join(f.root, f.publish('0.10.0'));
  fs.mkdirSync(path.join(dir, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'bin', 'housesitter.mjs'), 'half');
  for (const [n, at] of [['.build-old', Date.now() / 1000 - 25 * 3600], ['.build-slow', Date.now() / 1000 - 9 * 3600]]) { fs.mkdirSync(path.join(f.root, n)); fs.utimesSync(path.join(f.root, n), at, at); }
  const r = await run(f);
  assert.ok(r.ok, JSON.stringify(r));
  assert.notEqual(fs.readFileSync(path.join(dir, 'bin', 'housesitter.mjs'), 'utf8'), 'half');
  assert.deepEqual(folders(f), ['.build-slow', path.basename(dir)]);
  // The live release lost a file after it was checked: deploying it again puts it back.
  fs.writeFileSync(path.join(dir, 'bin', 'housesitter.mjs'), "import './gone.mjs';\n");
  const again = await run(f);
  assert.ok(again.ok && !again.already_live, JSON.stringify(again));
  assert.equal(liveTarget(f), dir);
  assert.doesNotMatch(fs.readFileSync(path.join(dir, 'bin', 'housesitter.mjs'), 'utf8'), /gone/);
});

test('deploys at once of a release that has just come out all succeed, with one whole folder live', async (t) => {
  const f = fixture();
  t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  f.publish('0.10.0');
  const script = `import { deploy } from ${JSON.stringify(new URL('../src/deploy.mjs', import.meta.url).href)};
    const r = await deploy({ name: 'housesitter', home: ${JSON.stringify(f.home)}, why: 'test', launchctl: () => ({ code: 1, stdout: '', stderr: '' }) });
    console.log(JSON.stringify(r)); process.exit(r.ok ? 0 : 1);`;
  const one = () => new Promise((res) => { const c = spawn(process.execPath, ['--input-type=module', '-e', script]); let o = ''; c.stdout.on('data', (d) => { o += d; }); c.stderr.on('data', (d) => { o += d; }); c.on('close', (code) => res({ code, o })); });
  const both = await Promise.all([one(), one(), one(), one()]);
  assert.deepEqual(both.map((x) => x.code), [0, 0, 0, 0], both.map((x) => x.o).join('\n'));
  assert.deepEqual(folders(f), [path.basename(liveTarget(f))]);
  assert.ok(fs.existsSync(path.join(liveTarget(f), '.housesitter-release.json')));
  assert.deepEqual(fs.readdirSync(f.root).filter((n) => n.endsWith('.tmp')), []);
});

test('a job file deploy may not write is said and never stops the rest; npm uses its own cache', { skip: process.getuid?.() === 0 }, async (t) => {
  const f = fixture();
  t.after(() => { fs.chmodSync(f.agents, 0o755); fs.rmSync(f.base, { recursive: true, force: true }); });
  const clone = path.join(f.clone, 'bin', 'housesitter.mjs');
  for (const l of ['bot.ouro.housesitter.off', 'bot.ouro.housesitter.on']) writePlist(f, l, plist(l, ['/usr/bin/node', clone], { interval: 60 }));
  fs.chmodSync(f.agents, 0o555);
  const off = await run(f);
  assert.equal(off.ok, true, 'neither job is loaded, so nothing runs the old path');
  assert.ok(off.jobs.every((j) => j.action === 'write-failed' && /EACCES/.test(j.detail)));
  const on = await run(f, { launchctl: fakeLaunchctl(new Set(['bot.ouro.housesitter.on'])).fn });
  assert.equal(on.failed, 'run');
  assert.deepEqual(on.failing.map((x) => x.label), ['bot.ouro.housesitter.on']);
  fs.chmodSync(f.agents, 0o755);
  fs.chmodSync(path.join(f.agents, 'bot.ouro.housesitter.off.plist'), 0);
  fs.rmSync(shimPath('housesitter', f.home));
  fs.chmodSync(path.dirname(shimPath('housesitter', f.home)), 0o555);
  const more = await run(f, { launchctl: fakeLaunchctl(new Set(['bot.ouro.housesitter.on'])).fn });
  fs.chmodSync(path.dirname(shimPath('housesitter', f.home)), 0o755);
  assert.equal(more.ok, true, JSON.stringify(more));
  assert.equal(more.steps.find((s) => s.step === 'shim').ok, false);
  assert.equal(more.jobs.find((j) => j.label.endsWith('.on')).action, 'reloaded');
  assert.ok(fs.existsSync(path.join(releasesRoot(f.home), '.npm-cache')));
});

test('local doctor reports a dangling current and the same release can be deployed again', async (t) => {
  const f = fixture();
  t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  f.publish('0.10.0', { prelude: `import fs from 'node:fs'; if (fs.existsSync(${JSON.stringify(currentLink('housesitter', f.home))})) throw Error('current exposed the build before checks passed');\n` });
  const bin = fileURLToPath(new URL('../bin/housesitter.mjs', import.meta.url));
  const doctor = (...args) => spawnSync(process.execPath, [bin, 'doctor', ...args], {
    encoding: 'utf8', env: { ...process.env, HOME: f.home, HOUSESITTER_CONFIG: path.join(f.home, 'empty.json') },
  });
  const run = () => deploy({ name: 'housesitter', home: f.home, why: 'test', launchctl: fakeLaunchctl().fn });
  const first = await run();
  assert.ok(first.ok);
  assert.equal(doctor().status, 0, 'a healthy release and a tool never deployed are fine');
  fs.rmSync(first.release, { recursive: true });
  const plain = doctor();
  assert.equal(plain.status, 1, plain.stderr);
  assert.ok(plain.stdout.includes(currentLink('housesitter', f.home)));
  assert.match(plain.stdout, /node bin\/housesitter\.mjs deploy housesitter .*--why/);
  const other = currentLink('shepherd', f.home);
  fs.mkdirSync(path.dirname(other));
  fs.symlinkSync('absent', other);
  const json = doctor('--json');
  assert.equal(json.status, 1, json.stderr);
  const lines = JSON.parse(json.stdout).lines;
  assert.ok(lines.some((s) => s.includes(first.release)));
  assert.ok(lines.some((s) => s.includes(other) && s.includes('absent')));
  assert.equal(fs.readlinkSync(other), 'absent', 'diagnosis leaves the link alone');
  const repaired = await run();
  assert.ok(repaired.ok, JSON.stringify(repaired));
  assert.ok(fs.existsSync(path.join(liveTarget(f), 'bin', 'housesitter.mjs')));
});

test('a dry run prints every step and changes nothing', async () => {
  const f = fixture();
  await deploy({ name: 'housesitter', ref: 'v0.9.0', clone: f.clone, why: 'test', home: f.home, uid: UID, launchctl: fakeLaunchctl().fn });
  const cloneBin = path.join(f.clone, 'bin', 'housesitter.mjs');
  writePlist(f, 'bot.ouro.housesitter.heartbeat', plist('bot.ouro.housesitter.heartbeat', ['/usr/local/bin/node', cloneBin, 'restart-copilot', '--heartbeat'], { interval: 30 }));
  f.publish('0.10.0');
  const before = { live: liveTarget(f), plist: readPlist(f, 'bot.ouro.housesitter.heartbeat'), folders: folders(f) };
  const lc = fakeLaunchctl(new Set(['bot.ouro.housesitter.heartbeat']));
  const r = await deploy({ name: 'housesitter', clone: f.clone, why: 'test', dry: true, home: f.home, uid: UID, launchctl: lc.fn });
  assert.equal(r.ok, true);
  assert.equal(r.dry_run, true);
  assert.equal(r.ref, 'v0.10.0', 'a dry run reads the remote tags');
  assert.ok(r.steps.some((s) => /would/.test(s.detail)));
  assert.deepEqual({ live: liveTarget(f), plist: readPlist(f, 'bot.ouro.housesitter.heartbeat'), folders: folders(f) }, before);
  assert.ok(lc.calls.every((c) => c.startsWith('print')), 'launchd was only read');
  fs.rmSync(f.base, { recursive: true, force: true });
});

// launchctl with state: bootout unloads, bootstrap loads (and can be made to fail a number of times first), print reads the state.
// `exits` gives the exit code of a label's runs (0 when absent); `keep` lists the labels that stay running.
function statefulLaunchctl(loaded = new Set(), failBootstrap = {}, { exits = {}, argv = {}, disabled = [], launch, keep = /apple-account|copilot-resume|keep-awake|housesitter\.memory|shepherd/ } = {}) {
  const calls = [], runs = {};
  const fn = (a) => {
    calls.push(a.join(' '));
    const label = a[0] === 'bootstrap' ? path.basename(a[2], '.plist') : (a[2] || a[1] || '').split('/').pop();
    if (a[0] === 'print-disabled') return { code: 0, stderr: '', stdout: disabled.map((l) => `"${l}" => disabled`).join('\n') };
    if (a[0] === 'print') return { code: loaded.has(label) ? 0 : 1, stderr: '', stdout: `x = {\n\tstate = ${keep.test(label) ? 'running\n\tpid = 7' : 'not running'}\n\truns = ${runs[label] ?? 1}\n\tlast exit code = ${exits[label] ?? 0}\n${argv[label] ? `\targuments = {\n\t\t${argv[label].join('\n\t\t')}\n\t}\n` : ''}}` };
    if (a[0] === 'kickstart') { runs[label] = (runs[label] ?? 1) + 1; if (launch) exits[label] = launch(label); }
    if (a[0] === 'bootout') { loaded.delete(label); return { code: 0, stderr: '' }; }
    if (a[0] === 'bootstrap') {
      if ((failBootstrap[label] ?? 0) > 0) { failBootstrap[label]--; return { code: 5, stderr: 'Bootstrap failed: 5: Input/output error' }; }
      loaded.add(label);
      return { code: 0, stderr: '' };
    }
    return { code: loaded.has(label) ? 0 : 1, stderr: '' };
  };
  return { calls, fn, loaded };
}

test('a bootstrap that fails once is retried after a pause, and the job is verified loaded', async () => {
  const f = fixture();
  await deploy({ name: 'housesitter', ref: 'v0.9.0', clone: f.clone, why: 'test', home: f.home, uid: UID, launchctl: fakeLaunchctl().fn });
  const cloneBin = path.join(f.clone, 'bin', 'housesitter.mjs');
  writePlist(f, 'bot.ouro.housesitter.apple-account', plist('bot.ouro.housesitter.apple-account', ['/usr/local/bin/node', cloneBin, 'apple-account', 'mini', '--watch'], { keepAlive: true }));
  f.publish('0.10.0');
  const pauses = [];
  const lc = statefulLaunchctl(new Set(['bot.ouro.housesitter.apple-account']), { 'bot.ouro.housesitter.apple-account': 1 });
  const r = await deploy({ name: 'housesitter', clone: f.clone, why: 'test', home: f.home, uid: UID, launchctl: lc.fn, sleep: (ms) => pauses.push(ms) });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(lc.calls.filter((c) => c.startsWith('bootstrap') && c.includes('apple-account')).length, 2);
  assert.ok(pauses.includes(2000), 'the retry waits before it tries again');
  assert.ok(lc.loaded.has('bot.ouro.housesitter.apple-account'));
  assert.equal(r.jobs.find((j) => j.label === 'bot.ouro.housesitter.apple-account').action, 'reloaded');
  fs.rmSync(f.base, { recursive: true, force: true });
});

test('a job that stays unloaded fails the deploy loudly, with the bootstrap command to run', async () => {
  const f = fixture();
  await deploy({ name: 'housesitter', ref: 'v0.9.0', clone: f.clone, why: 'test', home: f.home, uid: UID, launchctl: fakeLaunchctl().fn });
  const cloneBin = path.join(f.clone, 'bin', 'housesitter.mjs');
  writePlist(f, 'bot.ouro.housesitter.disk-prune', plist('bot.ouro.housesitter.disk-prune', ['/usr/local/bin/node', cloneBin, 'restart-copilot', '--disk-prune'], { interval: 600 }));
  f.publish('0.10.0');
  const file = path.join(f.agents, 'bot.ouro.housesitter.disk-prune.plist');
  const lc = statefulLaunchctl(new Set(['bot.ouro.housesitter.disk-prune']), { 'bot.ouro.housesitter.disk-prune': 99 });
  const r = await deploy({ name: 'housesitter', clone: f.clone, why: 'test', home: f.home, uid: UID, launchctl: lc.fn, sleep: () => {} });
  assert.equal(r.ok, false);
  assert.equal(r.failed, 'reload');
  assert.deepEqual(r.unloaded.map((u) => u.command), [`launchctl bootstrap gui/${UID} ${file}`]);
  assert.match(renderDeploy(r), new RegExp(`launchctl bootstrap gui/${UID} ${file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  fs.rmSync(f.base, { recursive: true, force: true });
});

test('a script a job runs that names this tool is repointed to the live release, and the job is kicked', async () => {
  const f = fixture();
  await deploy({ name: 'housesitter', ref: 'v0.9.0', clone: f.clone, why: 'test', home: f.home, uid: UID, launchctl: fakeLaunchctl().fn });
  const cloneBin = path.join(f.clone, 'bin', 'housesitter.mjs');
  const script = path.join(f.home, '.config', 'housesitter', 'peer-watch.sh');
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.writeFileSync(script, `#!/bin/sh\nexec /usr/local/bin/node ${cloneBin} peer watch mini --once\n`, { mode: 0o755 });
  writePlist(f, 'bot.ouro.housesitter-peer-watch', plist('bot.ouro.housesitter-peer-watch', ['/bin/sh', script], { interval: 60 }));
  const plistBefore = readPlist(f, 'bot.ouro.housesitter-peer-watch');
  f.publish('0.10.0');
  const lc = statefulLaunchctl(new Set(['bot.ouro.housesitter-peer-watch']));
  const r = await deploy({ name: 'housesitter', clone: f.clone, why: 'test', home: f.home, uid: UID, launchctl: lc.fn, sleep: () => {} });
  assert.equal(r.ok, true, JSON.stringify(r));
  const live = path.join(currentLink('housesitter', f.home), 'bin', 'housesitter.mjs');
  const body = fs.readFileSync(script, 'utf8');
  assert.ok(body.includes(live) && !body.includes(cloneBin), body);
  assert.equal(fs.statSync(script).mode & 0o777, 0o755, 'the script keeps its mode');
  assert.equal(readPlist(f, 'bot.ouro.housesitter-peer-watch'), plistBefore, 'the plist itself names no copy and is not rewritten');
  assert.ok(lc.calls.includes(`kickstart -k gui/${UID}/bot.ouro.housesitter-peer-watch`));
  fs.rmSync(f.base, { recursive: true, force: true });
});

test('an old copy of the tool in a job is pointed at the live release in place, and the argv keeps its length', async () => {
  const f = fixture();
  await deploy({ name: 'housesitter', ref: 'v0.9.0', clone: f.clone, why: 'test', home: f.home, uid: UID, launchctl: fakeLaunchctl().fn });
  const old = path.join(f.home, 'Library', 'Application Support', 'housesitter', 'app', 'bin', 'housesitter.mjs');
  const argv = ['/usr/local/bin/node', old, 'restart-copilot', '--heartbeat'];
  writePlist(f, 'bot.ouro.housesitter.heartbeat', plist('bot.ouro.housesitter.heartbeat', argv, { interval: 30 }));
  f.publish('0.10.0');
  const r = await deploy({ name: 'housesitter', clone: f.clone, why: 'test', home: f.home, uid: UID, launchctl: fakeLaunchctl().fn, sleep: () => {} });
  assert.equal(r.ok, true, JSON.stringify(r));
  const now = programArgs(readPlist(f, 'bot.ouro.housesitter.heartbeat'));
  assert.equal(now.length, argv.length, 'the same number of arguments');
  assert.deepEqual(now.filter((_, i) => i !== 1), argv.filter((_, i) => i !== 1), 'every other argument is untouched, in place');
  assert.equal(now[1], path.join(currentLink('housesitter', f.home), 'bin', 'housesitter.mjs'));
  fs.rmSync(f.base, { recursive: true, force: true });
});
test('a script whose tool path has a space is repointed to the quoted live release, and three deploys leave the line as it is', async () => {
  const f = fixture();
  await deploy({ name: 'housesitter', ref: 'v0.9.0', clone: f.clone, why: 'test', home: f.home, uid: UID, launchctl: fakeLaunchctl().fn });
  const old = path.join(f.home, 'Library', 'Application Support', 'housesitter', 'app', 'bin', 'housesitter.mjs');
  const script = path.join(f.home, '.config', 'housesitter', 'peer-watch.sh');
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.writeFileSync(script, `#!/bin/sh\nexec /usr/local/bin/node "${old}" peer watch mini --once\n`, { mode: 0o755 });
  writePlist(f, 'bot.ouro.housesitter-peer-watch', plist('bot.ouro.housesitter-peer-watch', ['/bin/sh', script], { interval: 60 }));
  f.publish('0.10.0');
  const live = path.join(currentLink('housesitter', f.home), 'bin', 'housesitter.mjs');
  const want = `#!/bin/sh\nexec /usr/local/bin/node "${live}" peer watch mini --once\n`;
  const lc = statefulLaunchctl(new Set(['bot.ouro.housesitter-peer-watch']));
  for (let i = 1; i <= 3; i++) {
    const r = await deploy({ name: 'housesitter', clone: f.clone, why: 'test', home: f.home, uid: UID, launchctl: lc.fn, sleep: () => {} });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(fs.readFileSync(script, 'utf8'), want, `after deploy ${i}`);
  }
  fs.rmSync(f.base, { recursive: true, force: true });
});

test('an unquoted clone path in a script becomes the quoted live release, keeps the arguments after it, and a second deploy changes nothing', async () => {
  const f = fixture();
  await deploy({ name: 'housesitter', ref: 'v0.9.0', clone: f.clone, why: 'test', home: f.home, uid: UID, launchctl: fakeLaunchctl().fn });
  const cloneBin = path.join(f.clone, 'bin', 'housesitter.mjs');
  const script = path.join(f.home, '.config', 'housesitter', 'peer-watch.sh');
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.writeFileSync(script, `#!/bin/sh\nexec /usr/local/bin/node ${cloneBin} peer watch mini --once --every 60\n`, { mode: 0o755 });
  writePlist(f, 'bot.ouro.housesitter-peer-watch', plist('bot.ouro.housesitter-peer-watch', ['/bin/sh', script], { interval: 60 }));
  f.publish('0.10.0');
  const live = path.join(currentLink('housesitter', f.home), 'bin', 'housesitter.mjs');
  const want = `#!/bin/sh\nexec /usr/local/bin/node "${live}" peer watch mini --once --every 60\n`;
  const lc = statefulLaunchctl(new Set(['bot.ouro.housesitter-peer-watch']));
  for (const i of [1, 2]) {
    const r = await deploy({ name: 'housesitter', clone: f.clone, why: 'test', home: f.home, uid: UID, launchctl: lc.fn, sleep: () => {} });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(fs.readFileSync(script, 'utf8'), want, `after deploy ${i}`);
  }
  fs.rmSync(f.base, { recursive: true, force: true });
});

test('shepherd gets the same swap: its clone-pointing plist is rewritten and reloaded, and housesitter\'s jobs are not its', async () => {
  const f = fixture();
  const cloneBin = path.join(f.clone, 'bin', 'shepherd.mjs');
  writePlist(f, 'bot.ouro.shepherd', plist('bot.ouro.shepherd', ['/usr/local/bin/node', cloneBin, 'watch'], { keepAlive: true }));
  writePlist(f, 'bot.ouro.housesitter.heartbeat', plist('bot.ouro.housesitter.heartbeat', ['/usr/local/bin/node', path.join(f.clone, 'bin', 'housesitter.mjs'), 'restart-copilot', '--heartbeat'], { interval: 30 }));
  const lc = fakeLaunchctl(new Set(['bot.ouro.shepherd', 'bot.ouro.housesitter.heartbeat']));
  const r = await deploy({ name: 'shepherd', ref: 'v0.9.0', clone: f.clone, why: 'test', home: f.home, uid: UID, launchctl: lc.fn });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.ok(readPlist(f, 'bot.ouro.shepherd').includes(path.join(currentLink('shepherd', f.home), 'bin', 'shepherd.mjs')));
  assert.ok(lc.calls.includes(`bootout gui/${UID}/bot.ouro.shepherd`));
  assert.ok(!lc.calls.some((c) => c.includes('heartbeat') && !c.startsWith('print')), 'housesitter\'s jobs are not shepherd\'s to reload');
  assert.ok(readPlist(f, 'bot.ouro.housesitter.heartbeat').includes(path.join(f.clone, 'bin', 'housesitter.mjs')));
  fs.rmSync(f.base, { recursive: true, force: true });
});

test('deploy writes the ~/.local/bin command for the tool, refreshes it, runs the live release, and leaves a file that is not its own', async () => {
  const f = fixture();
  const lc = fakeLaunchctl().fn;
  const shim = shimPath('shepherd', f.home);
  const dry = await deploy({ name: 'shepherd', ref: 'v0.9.0', clone: f.clone, why: 'test', dry: true, home: f.home, uid: UID, launchctl: lc });
  assert.match(dry.steps.find((s) => s.step === 'shim').detail, /would write/);
  assert.equal(fs.existsSync(shim), false, 'a dry run writes nothing');

  const r = await deploy({ name: 'shepherd', ref: 'v0.9.0', clone: f.clone, why: 'test', home: f.home, uid: UID, launchctl: lc });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.match(r.steps.find((s) => s.step === 'shim').detail, /written/);
  assert.ok(fs.statSync(shim).mode & 0o100, 'it is executable');
  const run = (extra = {}) => spawnSync(shim, ['--version'], { encoding: 'utf8', env: { HOME: f.home, PATH: '/usr/bin:/bin', ...extra } });
  assert.equal(run().stdout.trim(), '0.9.0', 'it runs the live release from a bare environment');

  f.publish('0.10.0');
  fs.rmSync(shim);
  const again = await deploy({ name: 'shepherd', clone: f.clone, why: 'test', home: f.home, uid: UID, launchctl: lc });
  assert.match(again.steps.find((s) => s.step === 'shim').detail, /written/, 'a deleted shim is regenerated');
  assert.equal(run().stdout.trim(), '0.10.0', 'and it follows the new release');
  const third = await deploy({ name: 'shepherd', clone: f.clone, why: 'test', home: f.home, uid: UID, launchctl: lc });
  assert.match(third.steps.find((s) => s.step === 'shim').detail, /is current/);

  fs.writeFileSync(shim, '#!/bin/sh\necho mine\n');
  const kept = await deploy({ name: 'shepherd', clone: f.clone, why: 'test', home: f.home, uid: UID, launchctl: lc });
  assert.match(kept.steps.find((s) => s.step === 'shim').detail, /left alone/);
  assert.match(fs.readFileSync(shim, 'utf8'), /echo mine/);
  fs.rmSync(f.base, { recursive: true, force: true });
});

test('a release older than the live one is refused unless the downgrade is asked for', async () => {
  const f = fixture();
  f.publish('0.11.0');
  await deploy({ name: 'housesitter', ref: 'v0.11.0', clone: f.clone, why: 'test', home: f.home, uid: UID, launchctl: fakeLaunchctl().fn });
  const before = liveTarget(f);
  const r = await deploy({ name: 'housesitter', ref: 'v0.9.0', clone: f.clone, why: 'test', home: f.home, uid: UID, launchctl: fakeLaunchctl().fn });
  assert.equal(r.ok, false);
  assert.equal(r.failed, 'downgrade');
  assert.equal(liveTarget(f), before, 'current still points at the newer release');
  const back = await deploy({ name: 'housesitter', ref: 'v0.9.0', clone: f.clone, why: 'test', home: f.home, uid: UID, allowDowngrade: true, launchctl: fakeLaunchctl().fn });
  assert.equal(back.ok, true);
  assert.notEqual(liveTarget(f), before);
  fs.rmSync(f.base, { recursive: true, force: true });
});

test('a job that cannot start on the new release fails the deploy, by name, and a job that is off is left alone', async () => {
  const f = fixture();
  await deploy({ name: 'housesitter', ref: 'v0.9.0', clone: f.clone, why: 'test', home: f.home, uid: UID, launchctl: fakeLaunchctl().fn });
  f.publish('0.10.0');
  const bin = path.join(currentLink('housesitter', f.home), 'bin/housesitter.mjs');
  const [good, broken, off] = ['steer', 'plugin-update-restart', 'os-updates'].map((n) => `bot.ouro.housesitter.${n}`);
  for (const l of [good, broken, off]) writePlist(f, l, plist(l, ['/usr/bin/node', bin, 'x'], { interval: 60 }));
  const lc = statefulLaunchctl(new Set([good, broken]), {}, { exits: { [broken]: 1 } });
  const r = await deploy({ name: 'housesitter', clone: f.clone, why: 'test', home: f.home, uid: UID, launchctl: lc.fn, sleep: () => {} });
  assert.equal(r.ok, false);
  assert.equal(r.failed, 'run');
  assert.deepEqual(r.failing, [{ label: broken, why: 'its last run exited 1' }]);
  assert.match(renderDeploy(r), /1 job does not run on it:\n  bot\.ouro\.housesitter\.plugin-update-restart: its last run exited 1/);
  assert.ok(lc.calls.includes(`kickstart gui/${UID}/${good}`));
  assert.ok(!lc.calls.some((c) => c.startsWith('kickstart') && c.endsWith(off)));
  const again = await deploy({ name: 'housesitter', clone: f.clone, why: 'test', home: f.home, uid: UID, launchctl: lc.fn, sleep: () => {} });
  assert.deepEqual([again.already_live, again.failing.map((x) => x.label)], [true, [broken]], 'deploying it again does not turn a failing job green');
});

function sequencedLaunchctl(label, previousExit, sequence) {
  const lc = statefulLaunchctl(new Set([label]), {}, { exits: { [label]: previousExit } });
  const seen = [];
  let started = false, i = 0;
  return {
    calls: lc.calls, seen,
    fn: (args) => {
      const result = lc.fn(args);
      if (args[0] === 'kickstart') { started = true; i = 0; }
      if (!started || args[0] !== 'print' || !args[1].endsWith(`/${label}`)) return result;
      const sample = sequence[Math.min(i++, sequence.length - 1)];
      seen.push(sample);
      return { code: 0, stdout: `x = {\n\tstate = ${sample.state}\n${sample.runs === null ? '' : `\truns = ${sample.runs ?? 2}\n`}${sample.exit === null ? '' : `\tlast exit code = ${sample.exit ?? previousExit}\n`}}`, stderr: '' };
    },
  };
}

test('deploy waits through count-up and starting for its own completed run, in both exit directions', async (t) => {
  for (const [previousExit, exit] of [[0, 3], [3, 0], [0, TAILNET_UNAVAILABLE_EXIT], [TAILNET_UNAVAILABLE_EXIT, 0]]) {
    await t.test(`${previousExit} to ${exit}`, async (t) => {
      const f = fixture();
      t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
      await run(f, { clone: f.clone });
      f.publish('0.10.0');
      const label = 'bot.ouro.housesitter.check-in';
      writePlist(f, label, plist(label, [process.execPath, path.join(currentLink('housesitter', f.home), 'bin', 'housesitter.mjs'), 'fleet', 'check-in'], { interval: 60 }));
      const sequence = [
        { state: 'xpcproxy', exit: previousExit },
        { state: 'running', exit: previousExit },
        { state: 'not running', exit },
      ];
      const lc = sequencedLaunchctl(label, previousExit, sequence);
      const r = await run(f, { clone: f.clone, launchctl: lc.fn, sleep: () => {}, runWait: 1000 });
      assert.deepEqual(lc.seen, sequence, 'neither the incremented count nor the previous exit proves completion');
      assert.equal(r.ok, exit !== 3, JSON.stringify(r));
      const row = r.jobs.find((j) => j.label === label);
      assert.equal(row.action, exit === 3 ? 'run-failed' : exit === TAILNET_UNAVAILABLE_EXIT ? 'ran-with-warning' : 'next-run');
      assert.match(row.detail, new RegExp(exit === TAILNET_UNAVAILABLE_EXIT ? `could not read Tailscale \\(exit ${exit}\\)` : `its last run exited ${exit}`));
      assert.equal(fs.existsSync(path.join(f.root, '.jobs', label)), exit !== 0, 'only a completed success clears the retry note');
      t.diagnostic(renderDeploy(r).split('\n').filter((line) => line.includes(label)).join('\n'));
    });
  }
});

test('same-release deploy catches a missed failure even when an older deploy cleared its retry note', async (t) => {
  const f = fixture();
  t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  await run(f, { clone: f.clone });
  const label = 'bot.ouro.housesitter.probe';
  writePlist(f, label, plist(label, [process.execPath, path.join(currentLink('housesitter', f.home), 'bin', 'housesitter.mjs'), 'probe'], { interval: 60 }));
  const note = path.join(f.root, '.jobs', label);
  assert.equal(fs.existsSync(note), false);
  for (const exit of [3, 3, 0]) {
    const lc = sequencedLaunchctl(label, 3, [{ state: 'xpcproxy' }, { state: 'running' }, { state: 'not running', exit }]);
    const r = await run(f, { clone: f.clone, launchctl: lc.fn, sleep: () => {}, runWait: 1000 });
    assert.equal(r.already_live, true);
    assert.equal(r.ok, exit === 0, JSON.stringify(r));
    assert.ok(lc.calls.includes(`kickstart gui/${UID}/${label}`), 'a missed or repeated failure is checked on this release');
    assert.equal(fs.existsSync(note), exit !== 0);
    assert.match(r.jobs.find((j) => j.label === label).detail, new RegExp(`its last run exited ${exit}`));
    t.diagnostic(renderDeploy(r).split('\n').filter((line) => line.includes(label)).join('\n'));
  }
  const lc = statefulLaunchctl(new Set([label]));
  const done = await run(f, { clone: f.clone, launchctl: lc.fn, sleep: () => {} });
  assert.equal(done.jobs.find((j) => j.label === label).action, 'unchanged');
  assert.ok(!lc.calls.some((c) => c.startsWith('kickstart')));
});

test('an unfinished new launch keeps the existing busy result and is checked on same-release retry', async (t) => {
  for (const state of ['xpcproxy', 'running']) await t.test(state, async (t) => {
    const f = fixture();
    t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
    await run(f, { clone: f.clone });
    f.publish('0.10.0');
    const label = 'bot.ouro.housesitter.probe';
    writePlist(f, label, plist(label, [process.execPath, path.join(currentLink('housesitter', f.home), 'bin', 'housesitter.mjs'), 'probe'], { interval: 60 }));
    const lc = sequencedLaunchctl(label, 3, [{ state }]);
    const pauses = [];
    const r = await run(f, { clone: f.clone, launchctl: lc.fn, sleep: (ms) => pauses.push(ms), runWait: 1000 });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.match(r.jobs.find((j) => j.label === label).detail, /busy with a run; not checked yet/);
    assert.deepEqual(pauses, [500, 500], 'the launch still gets the configured wait, not an unbounded one');
    assert.ok(fs.existsSync(path.join(f.root, '.jobs', label)));
    const retry = sequencedLaunchctl(label, 0, [{ state: 'not running', exit: 3 }]);
    const again = await run(f, { clone: f.clone, launchctl: retry.fn, sleep: () => {}, runWait: 1000 });
    assert.equal(again.already_live, true);
    assert.equal(again.ok, false, JSON.stringify(again));
    assert.equal(again.jobs.find((j) => j.label === label).action, 'run-failed');
    t.diagnostic(renderDeploy(r).split('\n').filter((line) => line.includes(label)).join('\n'));
  });
});

test('deploy waits out an older starting run before asking for its own, without extending the timeout', async (t) => {
  for (const ends of [true, false]) await t.test(ends ? 'old run ends' : 'old run times out', async (t) => {
    const f = fixture();
    t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
    await run(f, { clone: f.clone });
    f.publish('0.10.0');
    const label = 'bot.ouro.housesitter.probe';
    writePlist(f, label, plist(label, [process.execPath, path.join(currentLink('housesitter', f.home), 'bin', 'housesitter.mjs'), 'probe'], { interval: 60 }));
    const lc = sequencedLaunchctl(label, 3, [{ state: 'not running', exit: 0 }]);
    let waiting = true;
    const fn = (args) => {
      if (args[0] === 'kickstart') assert.equal(waiting, false, 'a starting older run is not proof of our launch');
      const r = lc.fn(args);
      return waiting && args[0] === 'print' ? { ...r, stdout: r.stdout.replace('state = not running', 'state = xpcproxy') } : r;
    };
    const pauses = [];
    const r = await run(f, { clone: f.clone, launchctl: fn, sleep: (ms) => { pauses.push(ms); if (ends) waiting = false; }, runWait: 1000 });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.deepEqual(pauses, ends ? [500] : [500, 500]);
    assert.equal(lc.calls.some((c) => c.startsWith('kickstart')), ends);
    assert.match(r.jobs.find((j) => j.label === label).detail, ends ? /its last run exited 0/ : /busy with a run; not checked yet/);
    assert.equal(fs.existsSync(path.join(f.root, '.jobs', label)), !ends);
  });
});

test('a fast completed launch needs no running observation, but absent or reset evidence cannot pass', async (t) => {
  for (const sample of [{ runs: 2, exit: 0 }, { runs: 1, exit: 0 }, { runs: 0, exit: 0 }, { runs: null, exit: 0 }, { runs: 2, exit: null }]) await t.test(JSON.stringify(sample), async (t) => {
    const f = fixture();
    t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
    await run(f, { clone: f.clone });
    f.publish('0.10.0');
    const label = 'bot.ouro.housesitter.probe';
    writePlist(f, label, plist(label, [process.execPath, path.join(currentLink('housesitter', f.home), 'bin', 'housesitter.mjs'), 'probe'], { interval: 60 }));
    const lc = sequencedLaunchctl(label, 3, [{ state: 'not running', ...sample }]);
    const r = await run(f, { clone: f.clone, launchctl: lc.fn, sleep: () => {}, runWait: 1000 });
    assert.equal(r.ok, sample.runs === 2 && sample.exit === 0, JSON.stringify(r));
    assert.match(r.jobs.find((j) => j.label === label).detail, sample.runs !== 2 ? /loaded, but it did not start/ : sample.exit === null ? /stopped by a signal/ : /its last run exited 0/);
  });
});

test('a KeepAlive job that keeps dying at startup fails the deploy; an interval job busy with an older run does not', async () => {
  const f = fixture();
  await deploy({ name: 'housesitter', ref: 'v0.9.0', clone: f.clone, why: 'test', home: f.home, uid: UID, launchctl: fakeLaunchctl().fn });
  f.publish('0.10.0');
  const bin = path.join(currentLink('housesitter', f.home), 'bin/housesitter.mjs');
  const [dying, busy] = ['apple-account', 'disk-prune'].map((n) => `bot.ouro.housesitter.${n}`);
  writePlist(f, dying, plist(dying, ['/usr/bin/node', bin, 'x'], { keepAlive: true }));
  writePlist(f, busy, plist(busy, ['/usr/bin/node', bin, 'x'], { interval: 60 }));
  let pid = 1;
  const lc = (a) => (a[0] === 'print' ? { code: 0, stderr: '', stdout: `x = {\n\tstate = running\n\tpid = ${a[1].endsWith(busy) ? 5 : pid++}\n\truns = 3\n\tlast exit code = 1\n}` } : { code: 0, stderr: '' });
  const r = await deploy({ name: 'housesitter', clone: f.clone, why: 'test', home: f.home, uid: UID, launchctl: lc, sleep: () => {}, runWait: 1000 });
  assert.deepEqual(r.failing.map((x) => x.label), [dying]);
  const again = await deploy({ name: 'housesitter', clone: f.clone, why: 'test', home: f.home, uid: UID, launchctl: lc, sleep: () => {}, runWait: 1000 });
  assert.deepEqual([again.already_live, again.failing.map((x) => x.label)], [true, [dying]], 'and still does the second time');
  assert.match(r.jobs.find((j) => j.label === busy).detail, /busy with a run; not checked yet/);
});

test('deploy accepts a check-in external failure visibly, but still fails a missing module and unknown exits; health keeps reporting', async (t) => {
  const f = fixture();
  t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  await run(f, { clone: f.clone });
  f.publish('0.10.0', { prelude: "if (process.argv.includes('--module-fault')) await import('./missing-module.mjs');\n" });
  const checkIn = 'bot.ouro.housesitter.check-in', other = 'bot.ouro.housesitter.steer';
  const bin = path.join(currentLink('housesitter', f.home), 'bin', 'housesitter.mjs');
  writePlist(f, checkIn, plist(checkIn, [process.execPath, bin, 'fleet', 'check-in'], { interval: 60 }));
  let exit = TAILNET_UNAVAILABLE_EXIT, loadError = '';
  const lc = statefulLaunchctl(new Set([checkIn]), {}, { launch: (label) => {
    if (label === checkIn) return exit;
    const r = spawnSync(process.execPath, [bin, '--module-fault'], { encoding: 'utf8' });
    loadError = r.stderr;
    return r.status;
  } });
  const ask = () => run(f, { clone: f.clone, launchctl: lc.fn, sleep: () => {} });
  const r = await ask();
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.failing, undefined);
  assert.match(renderDeploy(r), /check-in: ran-with-warning .*ran on this release, but could not read Tailscale \(exit 75\).*retry housesitter fleet check-in/);
  const saved = JSON.parse(JSON.stringify(r)).jobs.find((j) => j.label === checkIn);
  assert.equal(saved.action, 'ran-with-warning');
  assert.match(saved.detail, /could not read Tailscale/);
  const repeated = await ask();
  assert.equal(repeated.already_live, true);
  assert.equal(repeated.ok, true);
  assert.equal(repeated.jobs.find((j) => j.label === checkIn).action, 'ran-with-warning');
  exit = 0;
  const recovered = await ask();
  assert.equal(recovered.ok, true);
  assert.match(recovered.jobs.find((j) => j.label === checkIn).detail, /last run exited 0/);
  assert.equal((await ask()).jobs.find((j) => j.label === checkIn).action, 'unchanged');
  exit = TAILNET_UNAVAILABLE_EXIT;

  const state = path.join(f.base, 'health');
  fs.mkdirSync(state);
  let runs = 1;
  const told = [], counts = [];
  for (const [i, code] of [exit, exit, exit, exit, 0].entries()) {
    if (i !== 1) runs++;
    await pass({ state, now: 1e12 + i * EVERY_MS, host: 'fixture', check: async () => [judgeAgent({ label: checkIn, a: { loaded: true, runs, exit: code } })], tell: async (text) => { told.push(text); return { ok: true }; } });
    counts.push(told.length);
  }
  assert.deepEqual(counts, [0, 0, 1, 1, 2]);
  assert.match(told[0], /check-in: its last run exited 75/);
  assert.match(told[1], /healthy again/);

  // A new release asks each loaded job for new proof, including one that uses the same exit by accident.
  f.publish('0.11.0', { prelude: "if (process.argv.includes('--module-fault')) await import('./missing-module.mjs');\n" });
  writePlist(f, other, plist(other, [process.execPath, bin, '--module-fault'], { interval: 60 }));
  lc.loaded.add(other);
  const missing = await ask();
  assert.equal(missing.ok, false);
  assert.deepEqual(missing.failing.map((j) => j.label), [other]);
  assert.match(renderDeploy(missing), /check-in: ran-with-warning .*could not read Tailscale/);
  assert.match(loadError, /ERR_MODULE_NOT_FOUND/);
  const hook = `data:text/javascript,${encodeURIComponent(`
    import { register } from 'node:module';
    register('data:text/javascript,' + encodeURIComponent(${JSON.stringify(`
      export async function load(url, context, next) {
        const r = await next(url, context);
        if (!url.endsWith('/src/deploy.mjs')) return r;
        return { ...r, source: String(r.source).replace('export async function deploy(', 'async function unusedDeploy(') + '\\nexport async function deploy() { return JSON.parse(process.env.DEPLOY_FIXTURE); }' };
      }
    `)}));
  `)}`;
  for (const result of [r, repeated, missing, { ...missing, failed: 'reload', unloaded: [{ label: other, command: 'launchctl bootstrap <fixture>' }] }]) for (const format of [[], ['--quiet'], ['--json'], ['--quiet', '--json']]) {
    const cli = spawnSync(process.execPath, ['--import', hook, fileURLToPath(new URL('../bin/housesitter.mjs', import.meta.url)), 'deploy', 'housesitter', '--why', 'synthetic deploy result', ...format], {
      encoding: 'utf8', env: { ...process.env, XPC_SERVICE_NAME: '0', DEPLOY_FIXTURE: JSON.stringify(result) },
    });
    assert.equal(cli.status, result.ok ? 0 : 1, cli.stderr);
    if (format.includes('--json')) {
      const output = JSON.parse(cli.stdout);
      assert.equal(output.ok, result.ok);
      assert.ok((output.result || output).jobs?.some((j) => j.label === checkIn && j.action === 'ran-with-warning'), cli.stdout);
    } else assert.match(cli.stdout, /check-in: ran-with-warning .*could not read Tailscale/);
  }
  exit = 1;
  f.publish('0.12.0');
  const unknown = await ask();
  assert.ok(unknown.failing.some((j) => j.label === checkIn), JSON.stringify(unknown));
  exit = TAILNET_UNAVAILABLE_EXIT;
  f.publish('0.13.0');
  const wrongJob = statefulLaunchctl(new Set([checkIn, other]), {}, { exits: { [other]: exit } });
  const wrong = await run(f, { clone: f.clone, launchctl: wrongJob.fn, sleep: () => {} });
  assert.ok(wrong.failing.some((j) => j.label === other), JSON.stringify(wrong));
});

test('the launchctl a real deploy uses hands back what launchd printed', { skip: process.platform !== 'darwin' }, () => {
  const r = defaultLaunchctl(['help']);
  assert.match(r.stdout + r.stderr, /print/);
  assert.equal(typeof r.stdout, 'string');
});
