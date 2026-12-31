// housesitter restart-copilot --plugin-updates: a fake sessions folder, a fake plugin cache and a pretend Mac decide
// when the agent is told about a plugin update. Nothing here needs the real app.
import './setup.mjs';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { changedFixed, cmpVersion, decide, findUpdates, installPluginAgent, loadedPlugins, newestReleases, pass, PLUGIN_LABEL, realPluginDeps, reasonFor, renderPass } from '../src/plugin-updates.mjs';

const SCRATCH = process.env.TMPDIR; // the sandbox setup.mjs removes
const created = [];
after(() => { for (const d of created) fs.rmSync(d, { recursive: true, force: true }); });

const DESK_RULE_STUB = path.join(import.meta.dirname, 'fixtures', 'desk-plugin-update.stub.mjs');
const HELPER = { 'hooks/lib/current-release.cjs': 'x', 'hooks/copilot-skill-current.cjs': 'x' };
const SKILL = (desc, body = 'body') => `---\ndescription: ${desc}\n---\n${body}\n`;

// A loaded Desk 3.2.154 (with or without the helper files) and a cached 3.2.167 with the given files; `stub` puts Desk's rule
// (or a given module source) in the cached release.
function deskCase({ loaded = {}, next = {}, helper = true, module = null }) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-desk-rule-'));
  const sessionsDir = path.join(home, 'sessions'), cacheDir = path.join(home, 'cache');
  const base = { 'skills/s/SKILL.md': SKILL('old'), 'hooks/copilot-hooks.json': '{}', 'hooks/lib/helper.cjs': 'h1' };
  plugin(path.join(sessionsDir, 'agency-plugin-X101.p101', 'root-0', 'desk'), 'desk', '3.2.154', { files: { ...base, ...(helper ? HELPER : {}), ...loaded } });
  const entry = path.join(cacheDir, 'entries', 'entry-0');
  plugin(entry, 'desk', '3.2.167', { files: { ...base, ...HELPER, ...next } });
  if (module === 'stub') { fs.mkdirSync(path.join(entry, 'mcp', 'src', 'runtime'), { recursive: true }); fs.copyFileSync(DESK_RULE_STUB, path.join(entry, 'mcp', 'src', 'runtime', 'plugin-update.js')); }
  else if (module) { fs.mkdirSync(path.join(entry, 'mcp', 'src', 'runtime'), { recursive: true }); fs.writeFileSync(path.join(entry, 'mcp', 'src', 'runtime', 'plugin-update.js'), module); }
  fs.writeFileSync(path.join(cacheDir, 'cache_index.json'), JSON.stringify({ entries: { 'copilot:github:org/repo:plugins/desk@release': { spec: 'copilot:github:org/repo:plugins/desk@release', dir_name: 'entry-0', fetched_at: 1, resolved_sha: SHA } } }));
  return { sessionsDir, cacheDir };
}

async function verdict(ag) {
  const m = mac(ag);
  const r = await pass({ app: 'Fake Copilot' }, m.deps);
  return { told: m.told.length === 1, code: r.decision.code };
}

const BUNDLE = '/Applications/Fake Copilot.app';
const SHA = 'a'.repeat(40);

function plugin(dir, name, version, { claude = false, files = {} } = {}) {
  const d = claude ? path.join(dir, '.claude-plugin') : dir;
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'plugin.json'), JSON.stringify({ name, version }));
  for (const [rel, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); }
}

// sessions: { <pid>: { desk: '3.2.154', ... } }; cache: [{ spec, name, version, fetched_at }]
function fakePluginCache(sessions, cache) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-plugins-'));
  const sessionsDir = path.join(home, 'sessions'), cacheDir = path.join(home, 'cache');
  for (const [pid, plugins] of Object.entries(sessions)) {
    Object.entries(plugins).forEach(([name, v], i) => plugin(path.join(sessionsDir, `agency-plugin-X${pid}.p${pid}`, `root-${i}`, name), name, v, { claude: name === 'crew', files: { 'skills/s/SKILL.md': 'old text' } }));
  }
  const entries = {};
  cache.forEach((c, i) => {
    const dir = `entry-${i}`;
    plugin(path.join(cacheDir, 'entries', dir), c.name, c.version, { files: c.files ?? { 'skills/s/SKILL.md': 'new text' } });
    entries[c.spec] = { spec: c.spec, dir_name: dir, fetched_at: c.fetched_at ?? 1000 + i, resolved_sha: SHA };
  });
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.writeFileSync(path.join(cacheDir, 'cache_index.json'), JSON.stringify({ entries }));
  return { home, sessionsDir, cacheDir };
}

const spec = (n, ref = 'main') => `copilot:github:org/repo:plugins/${n}@${ref}`;

// The app (pid 100) owns the session processes 101 and 102; pid 900 is a terminal CLI that is not the app's.
const procs = [
  { pid: 100, ppid: 1, command: `${BUNDLE}/Contents/MacOS/fake` },
  { pid: 101, ppid: 100, command: 'agency copilot' }, { pid: 102, ppid: 100, command: 'agency copilot' },
  { pid: 900, ppid: 1, command: 'agency copilot' },
];

function mac(ag, { running = true, state = {}, reach = true } = {}) {
  const m = { told: [], saved: [], logs: [], state, reach };
  m.deps = {
    now: () => Date.parse('2026-11-15T16:00:00Z'), appDir: () => BUNDLE, ps: async () => (running ? procs : []), appExe: async () => 'fake', startedAt: async () => m.started ?? 5,
    sessionsDir: ag.sessionsDir, cacheDir: ag.cacheDir,
    readState: () => m.state, writeState: (o) => { m.state = o; m.saved.push(o); },
    tell: async (text) => { m.told.push(text); return m.reach ? { ok: true } : { ok: false, error: 'no answer' }; },
    log: (l) => m.logs.push(l),
  };
  return m;
}

test('cmpVersion: numeric parts, not text; a pre-release sorts first', () => {
  assert.equal(cmpVersion('3.2.154', '3.2.167'), -1);
  assert.equal(cmpVersion('3.2.9', '3.2.10'), -1);
  assert.equal(cmpVersion('3.2', '3.2.0'), 0);
  assert.equal(cmpVersion('v1.0.0', '1.0.0-rc.1'), 1);
  assert.equal(cmpVersion('2.32.0', '2.32.0'), 0);
});

test('loadedPlugins reads both manifest places and only processes the app owns', () => {
  const ag = fakePluginCache({ 101: { desk: '3.2.154', crew: '0.2.23' }, 900: { desk: '1.0.0' } }, []);
  const got = loadedPlugins(ag.sessionsDir, (pid) => pid !== 900);
  assert.deepEqual(got.map((l) => `${l.name} ${l.version} ${l.pid}`).sort(), ['crew 0.2.23 101', 'desk 3.2.154 101']);
});

test('newestReleases: Copilot branch entries only, never a pinned commit or another harness, newest fetch wins', () => {
  const ag = fakePluginCache({}, [
    { spec: spec('desk', 'release'), name: 'desk', version: '3.2.167', fetched_at: 2000 },
    { spec: spec('desk', 'b'.repeat(40)), name: 'desk', version: '3.2.82', fetched_at: 3000 },
    { spec: spec('desk', 'main').replace('copilot:', 'claude:'), name: 'desk', version: '9.9.9', fetched_at: 4000 },
    { spec: spec('cit'), name: 'cit', version: '0.1.81', fetched_at: 100 },
  ]);
  const n = newestReleases(ag.cacheDir);
  assert.equal(n.get('desk').version, '3.2.167');
  assert.equal(n.get('cit').version, '0.1.81');
  assert.equal(newestReleases(path.join(ag.home, 'nope')).size, 0, 'no cache is no news');
});

test('findUpdates: the oldest loaded copy is the from, a newer copy is no update, and a watch list narrows it', () => {
  const ag = fakePluginCache({ 101: { desk: '3.2.154', 'ms-desk': '2.32.0', superpowers: '1.0.0' }, 102: { desk: '3.2.167', 'ms-desk': '2.33.0' } }, [
    { spec: spec('desk', 'release'), name: 'desk', version: '3.2.167' },
    { spec: spec('ms-desk'), name: 'ms-desk', version: '2.32.0' },
    { spec: spec('superpowers'), name: 'superpowers', version: '7.0.0' },
  ]);
  const loaded = loadedPlugins(ag.sessionsDir, () => true), newest = newestReleases(ag.cacheDir);
  const u = findUpdates(loaded, newest, { watched: ['desk', 'ms-desk'] }).updates;
  assert.deepEqual(u.map((x) => [x.name, x.from, x.to, x.sessions]), [['desk', '3.2.154', '3.2.167', 1]]);
  assert.deepEqual(findUpdates(loaded, newest).updates.map((x) => x.name), ['desk', 'superpowers'], 'by default every loaded plugin counts');
  assert.equal(reasonFor(u), 'a plugin update (desk 3.2.154 → 3.2.167)');
});

test('decide: an older notice still covers a waiting update until the app picks it up', () => {
  const base = { appRunning: true, updates: [{ name: 'desk', from: '1', to: '2' }] };
  assert.equal(decide(base).action, 'tell');
  assert.equal(decide({ ...base, appRunning: false }).code, 'app-not-running');
  assert.equal(decide({ ...base, updates: [] }).code, 'current');
  assert.equal(decide({ ...base, told: { desk: '2' } }).code, 'told');
  assert.equal(decide({ ...base, told: { desk: '1.9' } }).code, 'told');
  assert.equal(decide({ ...base, told: { desk: '1' } }).action, 'tell');
});

test('pass: tells the agent once, restarts nothing, and tries again when the notice did not arrive', async () => {
  const ag = fakePluginCache({ 101: { desk: '3.2.154' }, 102: { desk: '3.2.167' }, 900: { desk: '1.0.0' } }, [{ spec: spec('desk', 'release'), name: 'desk', version: '3.2.167' }]);
  const m = mac(ag, { reach: false });
  const lost = await pass({ app: 'Fake Copilot' }, m.deps);
  assert.deepEqual([lost.told, m.state.told], [false, {}], 'an undelivered notice is not recorded as told');
  assert.match(m.logs[0], /could not tell the agent: no answer/);
  m.reach = true;
  const r = await pass({ app: 'Fake Copilot' }, m.deps);
  assert.equal(r.told, true);
  assert.equal(r.loaded_processes, 2, 'the terminal CLI (pid 900) is not the app and is not counted');
  assert.match(m.told[1], /desk 3\.2\.154 → 3\.2\.167.*Changed: desk: skills\/s\/SKILL\.md\. Nothing was restarted/);
  assert.equal(m.state.told.desk.to, '3.2.167');
  assert.equal((await pass({ app: 'Fake Copilot' }, m.deps)).decision.code, 'told');
  assert.equal(m.told.length, 2);
});

const check = { app: 'Fake Copilot' };
const until = '2026-11-15T19:00:00Z';

function patches(options) {
  const ag = fakePluginCache({ 101: { desk: '3.2.100' } }, [{ spec: spec('desk'), name: 'desk', version: '3.2.101' }]);
  const m = mac(ag, options);
  const start = m.deps.now();
  m.deps.now = () => m.time;
  m.time = start;
  m.release = (patch, files = {}) => {
    const dir = `patch-${patch}`;
    plugin(path.join(ag.cacheDir, 'entries', dir), 'desk', `3.2.${patch}`, { files: { 'skills/s/SKILL.md': 'pending', ...files } });
    fs.writeFileSync(path.join(ag.cacheDir, 'cache_index.json'), JSON.stringify({ entries: { desk: { spec: spec('desk'), dir_name: dir, fetched_at: patch } } }));
  };
  return m;
}

test('Desk 3.2.1517 through 3.2.1556: 40 distinct notices reduce to one pending restart without an answer', async () => {
  const m = patches();
  const loaded = path.join(m.deps.sessionsDir, 'agency-plugin-X101.p101/root-0/desk');
  plugin(loaded, 'desk', '3.2.1516');
  // A stateless control renders each candidate without touching the recipient's pending decision.
  const candidates = new Set();
  const control = { ...m.deps, readState: () => ({}), writeState: () => {}, tell: async (text) => { candidates.add(text); return { ok: true }; } };
  for (let patch = 1517; patch <= 1556; patch++) {
    m.release(patch, { 'skills/s/SKILL.md': `revision ${patch}`, [`skills/${patch}/SKILL.md`]: 'added', 'hooks/start.js': 'same hook' });
    await pass(check, control);
    const r = await pass(check, m.deps);
    assert.equal(r.decision.code, patch === 1517 ? 'update' : 'told');
    m.time += 300000;
  }
  assert.equal(candidates.size, 40);
  assert.equal(m.told.length, 1);
  assert.match(m.told[0], /desk 3\.2\.1516 → 3\.2\.1517/);
  assert.match(m.told[0], /housesitter restart-copilot --plugin-updates --defer-until/);
  plugin(loaded, 'desk', '3.2.1556'); // the app restarted and picked it up
  m.started = 6;
  m.release(1557);
  assert.equal((await pass(check, m.deps)).told, true);
  assert.match(m.told[1], /desk 3\.2\.1556 → 3\.2\.1557/);
});

test('a deferral answered during delivery survives; overlapping checks send one reminder at the deadline', async () => {
  const m = patches();
  const send = m.deps.tell;
  m.deps.tell = async (text) => {
    m.deps.tell = send;
    await pass({ ...check, defer_until: '2026-11-15T20:00:00+01:00' }, m.deps);
    return send(text);
  };
  await pass(check, m.deps);
  m.time = Date.parse(until) - 1;
  assert.match(renderPass(await pass({ ...check, dry_run: true }, m.deps)), /deferred.*19:00:00/);
  await pass(check, m.deps);
  assert.equal(m.told.length, 1);
  m.time++;
  m.deps.tell = async (text) => {
    m.deps.tell = send;
    assert.equal((await pass(check, m.deps)).decision.code, 'busy');
    return send(text);
  };
  await pass(check, m.deps);
  await pass(check, m.deps);
  assert.equal(m.told.length, 2);
  assert.match(m.told[1], /reminder.*nothing new/i);
});

test('deferring a later patch during delivery survives a session exiting and does not hide an unseen plugin', async () => {
  const ag = fakePluginCache({ 101: { desk: '1' }, 102: { desk: '2', cit: '1' } }, [
    { spec: spec('desk'), name: 'desk', version: '2' }, { spec: spec('cit'), name: 'cit', version: '1' },
  ]);
  const m = mac(ag);
  const send = m.deps.tell;
  m.deps.tell = async (text) => {
    m.deps.tell = send;
    plugin(path.join(ag.cacheDir, 'entries/entry-0'), 'desk', '3', { files: { 'skills/extra.md': 'new' } });
    plugin(path.join(ag.cacheDir, 'entries/entry-1'), 'cit', '2', { files: { 'hooks/start.js': 'new' } });
    const r = await pass({ ...check, defer_until: until }, m.deps);
    assert.deepEqual(r.decision.plugins, ['desk']);
    return send(text);
  };
  await pass(check, m.deps);
  m.deps.ps = async () => procs.filter((p) => p.pid !== 101);
  await pass(check, m.deps);
  assert.match(m.told[1], /cit.*hooks\/start\.js/);
  assert.doesNotMatch(m.told[1], /desk/);
  m.deps.now = () => Date.parse(until);
  await pass(check, m.deps);
  assert.match(m.told[2], /desk.*skills\/extra\.md/);
  assert.doesNotMatch(m.told[2], /cit/);
});

test('only material changes break through; a repeat names the exact delta since successful delivery', async () => {
  const m = patches();
  const first = { 'hooks/start.js': 'first', 'skills/kept.md': 'same', 'skills/dropped.md': 'gone later' };
  m.release(101, first);
  await pass(check, m.deps);
  const extra = Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`skills/add-${i}.md`, 'new']));
  m.release(102, { ...first, ...extra });
  await pass({ ...check, defer_until: until }, m.deps);
  await pass(check, m.deps);
  assert.equal(m.told.length, 1);
  const next = { ...extra, 'hooks/start.js': 'second', 'skills/kept.md': 'same' };
  m.release(103, next);
  m.reach = false;
  assert.equal((await pass(check, m.deps)).told, false);
  m.reach = true;
  await pass(check, m.deps);
  assert.equal(m.told[2], m.told[1]);
  assert.match(m.told[2], /since.*notice.*hooks\/start\.js/i);
  assert.match(m.told[2], /no longer pending: skills\/dropped\.md/i);
  assert.deepEqual(m.told[2].match(/skills\/add-\d+\.md/g), Object.keys(extra).sort());
  assert.doesNotMatch(m.told[2], /skills\/kept\.md|skills\/s\/SKILL\.md|\+\d+ more/);
  m.release(104, next);
  await pass(check, m.deps);
  assert.equal(m.told.length, 3);
  const fixed = { ...next, 'plugin.json': JSON.stringify({ name: 'desk', version: '3.2.105', security_fix: 'CVE-2026-1' }) };
  m.release(105, fixed);
  await pass(check, m.deps);
  assert.match(m.told[3], /security fix: CVE-2026-1/);
  assert.doesNotMatch(m.told[3], /hooks\/start|add-\d/);
  m.release(106, { ...fixed, 'skills/new.md': 'later' });
  await pass(check, m.deps);
  assert.equal(m.told.length, 4);
  m.time = Date.parse(until);
  await pass(check, m.deps);
  assert.match(m.told[4], /reminder.*skills\/new\.md/i);
  assert.doesNotMatch(m.told[4], /security fix:|hooks\/start/);
});

test('a legacy notice migrates quietly, but a newly declared security fix matters even on the same path', async () => {
  const m = patches({ state: { told: { desk: '3.2.101' } } });
  m.release(102);
  await pass({ ...check, dry_run: true }, m.deps);
  assert.equal(m.saved.length, 0);
  await pass(check, m.deps);
  await pass({ ...check, defer_until: until }, m.deps);
  for (const patch of [103, 104]) {
    m.release(patch, { 'plugin.json': JSON.stringify({ name: 'desk', version: `3.2.${patch}`, security_fix: 'advisory-1' }) });
    await pass(check, m.deps);
  }
  assert.equal(m.told.length, 1);
  assert.match(m.told[0], /security fix.*advisory-1/i);
});

test('migration does not silently acknowledge a security fix in a newer patch', async () => {
  const m = patches({ state: { told: { desk: '3.2.101' } } });
  m.release(102, { 'plugin.json': JSON.stringify({ name: 'desk', version: '3.2.102', security_fix: 'advisory-2' }) });
  await pass(check, m.deps);
  await pass(check, m.deps);
  assert.equal(m.told.length, 1);
  assert.match(m.told[0], /did not record paths.*advisory-2/);
});

test("one plugin breaking through does not report or consume another plugin's unseen changes", async () => {
  const ag = fakePluginCache({ 101: { desk: '1', cit: '1' } }, ['desk', 'cit'].map((name) => ({ spec: spec(name), name, version: '2' })));
  const m = mac(ag);
  await pass(check, m.deps);
  await pass({ ...check, defer_until: until }, m.deps);
  const update = (i, name, files) => plugin(path.join(ag.cacheDir, 'entries', `entry-${i}`), name, '3', { files });
  update(0, 'desk', { 'skills/new.md': 'later' });
  update(1, 'cit', { 'hooks/new.js': 'now' });
  await pass(check, m.deps);
  assert.match(m.told[1], /cit.*hooks\/new\.js/);
  assert.doesNotMatch(m.told[1], /desk|skills\/new/);
  m.deps.now = () => Date.parse(until);
  await pass(check, m.deps);
  assert.match(m.told[2], /desk.*skills\/new\.md/);
});

test('live Desk scripts and security skill bodies do not break through; a changed hook registration does', async () => {
  const ag = deskCase({ next: { 'skills/s/SKILL.md': SKILL('new'), 'skills/security/SKILL.md': SKILL('fix') }, module: 'stub' });
  const m = mac(ag);
  await pass(check, m.deps);
  const entry = path.join(ag.cacheDir, 'entries', 'entry-0');
  plugin(entry, 'desk', '3.2.168', { files: { 'hooks/lib/helper.cjs': 'live', 'skills/security/SKILL.md': SKILL('fix', 'live text') } });
  await pass(check, m.deps);
  assert.equal(m.told.length, 1);
  plugin(entry, 'desk', '3.2.169', { files: { 'hooks/copilot-hooks.json': '{"changed":true}' } });
  await pass(check, m.deps);
  assert.match(m.told[1], /hooks\/copilot-hooks\.json/);
  assert.doesNotMatch(m.told[1], /helper\.cjs|security\/SKILL/);
});

test('sessions that come and go in one run of the app bring no notice per patch', async () => {
  const m = patches();
  const loaded = path.join(m.deps.sessionsDir, 'agency-plugin-X101.p101/root-0/desk');
  for (let patch = 101; patch <= 106; patch++) {
    m.release(patch, { 'skills/s/SKILL.md': `revision ${patch}` });
    await pass(check, m.deps);
    plugin(loaded, 'desk', `3.2.${patch}`, { files: { 'skills/s/SKILL.md': `revision ${patch}` } }); // a new session loads what is newest
  }
  assert.equal(m.told.length, 1);
});

test('a deadline holds through a restart of the app', async () => {
  const m = patches();
  await pass(check, m.deps);
  await pass({ ...check, defer_until: until }, m.deps);
  plugin(path.join(m.deps.sessionsDir, 'agency-plugin-X101.p101/root-0/desk'), 'desk', '3.2.101');
  m.started = 6;
  m.release(102, { 'skills/s/SKILL.md': 'newer' });
  assert.equal((await pass(check, m.deps)).decision.code, 'deferred');
  m.time = Date.parse(until);
  await pass(check, m.deps);
  assert.equal(m.told.length, 2);
  assert.match(m.told[1], /3\.2\.101 → 3\.2\.102/);
});

test('a check cut off while sending keeps the next one quiet for ten minutes, never for good', async () => {
  const m = patches();
  const send = m.deps.tell;
  m.deps.tell = () => new Promise(() => {}); // the Mac goes down here
  void pass(check, m.deps);
  while (!m.state.told) await new Promise(setImmediate);
  m.deps.tell = send;
  m.time += 9 * 60000;
  assert.equal((await pass(check, m.deps)).decision.code, 'busy');
  m.time += 60000;
  assert.equal((await pass(check, m.deps)).told, true);
  assert.equal((await pass(check, m.deps)).decision.code, 'told');
  assert.equal(m.told.length, 1);
});

test('an answer counts even when its delivery is reported as failed', async () => {
  const m = patches();
  m.deps.tell = async () => { await pass({ ...check, defer_until: until }, m.deps); throw new Error('no answer in time'); };
  assert.equal((await pass(check, m.deps)).told, false);
  assert.equal((await pass(check, m.deps)).decision.code, 'deferred');
});

test('a state file that cannot be read costs one extra notice, not every later one', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-state-'));
  fs.writeFileSync(path.join(home, 'plugin-updates.json'), '{"told":{"desk"');
  const deps = realPluginDeps({ home, state: home });
  assert.deepEqual(deps.readState(), {});
  deps.writeState({ told: { desk: '1' } });
  assert.deepEqual(deps.readState(), { told: { desk: '1' } });
});

test("another host's hook list, an old session leaving and a fix already loaded change nothing for the agent", async () => {
  const m = patches();
  const loaded = path.join(m.deps.sessionsDir, 'agency-plugin-X101.p101/root-0/desk');
  const manifest = (patch) => ({ 'plugin.json': JSON.stringify({ name: 'desk', version: `3.2.${patch}`, hooks: './hooks/copilot-hooks.json', security_fix: 'CVE-2026-2' }) });
  plugin(loaded, 'desk', '3.2.100', { files: manifest(100) });
  m.release(101, { ...manifest(101), 'hooks/hooks.json': 'one', 'hooks/copilot-hooks.json': 'same' });
  await pass(check, m.deps);
  assert.doesNotMatch(m.told[0], /security fix:/);
  m.release(102, { ...manifest(102), 'hooks/hooks.json': 'two', 'hooks/copilot-hooks.json': 'same' });
  await pass(check, m.deps);
  m.release(103, { ...manifest(103), 'hooks/hooks.json': 'two' });
  await pass(check, m.deps);
  assert.equal(m.told.length, 1);
  m.release(104, { ...manifest(104), 'hooks/copilot-hooks.json': 'changed' });
  await pass(check, m.deps);
  assert.match(m.told[1], /hooks\/copilot-hooks\.json/);
});

test('a long first notice lists 40 files and says where the rest are; a bare version bump of agency.json is nothing', async () => {
  const m = patches();
  m.release(101, Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`skills/n${i}.md`, 'new'])));
  await pass(check, m.deps);
  assert.match(m.told[0], / and 21 more \(all of them: housesitter restart-copilot --plugin-updates --dry-run\)/);
  const a = fs.mkdtempSync(path.join(SCRATCH, 'a-')), b = fs.mkdtempSync(path.join(SCRATCH, 'b-'));
  for (const [dir, version] of [[a, '1'], [b, '2']]) plugin(dir, 'desk', version, { files: { 'agency.json': JSON.stringify({ version, engines: ['copilot'] }) } });
  assert.deepEqual(changedFixed(a, b, 'desk'), []);
});

test('deferral is local, validates the instant and respects dry run', async () => {
  const m = patches({ state: { told: { desk: '3.2.101' } } });
  m.release(101, { 'hooks/start.js': 'already notified' });
  for (const date of ['', '2026-12-01T10:00', '2027-02-30T10:00Z', '2026-11-15T16:00:00Z', 'not a date']) {
    await assert.rejects(pass({ ...check, defer_until: date }, m.deps), /--defer-until/);
  }
  const r = await pass({ ...check, defer_until: until, dry_run: true }, m.deps);
  assert.match(renderPass(r), /would defer.*19:00:00/);
  assert.deepEqual([m.told, m.saved, m.logs], [[], [], []]);
  await pass({ ...check, defer_until: '2026-11-15T17:00Z' }, m.deps);
  await pass({ ...check, defer_until: until }, m.deps);
  m.release(102, { 'hooks/start.js': 'already notified', 'skills/extra.md': 'later' });
  m.time = Date.parse('2026-11-15T17:00Z');
  assert.equal((await pass(check, m.deps)).decision.code, 'deferred');
  assert.equal(m.told.length, 0);
});

test('pass --dry-run previews the notice, and changes and logs nothing', async () => {
  const m = mac(fakePluginCache({ 101: { desk: '3.2.154' } }, [{ spec: spec('desk', 'release'), name: 'desk', version: '3.2.167' }]));
  assert.equal((await pass({ app: 'Fake Copilot', dry_run: true }, m.deps)).decision.action, 'tell');
  assert.deepEqual([m.told, m.logs, m.saved], [[], [], []]);
});

test('the launchd agent runs one quiet pass every five minutes and is written where Desk looks', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-plugin-agent-'));
  const calls = [];
  const r = await installPluginAgent({ node: '/n/node', bin: '/b/housesitter.mjs', env: {}, home, uid: 501, launchctl: async (a) => { calls.push(a.join(' ')); return { code: 0, stderr: '' }; } });
  assert.equal(r.ok, true);
  const text = fs.readFileSync(r.plist, 'utf8');
  assert.match(text, new RegExp(`<string>${PLUGIN_LABEL}</string>`));
  assert.match(text, /<string>restart-copilot<\/string>\s*<string>--plugin-updates<\/string>\s*<string>--quiet<\/string>/);
  assert.match(text, /<key>StartInterval<\/key><integer>300<\/integer>/);
  assert.match(text, /<key>ProcessType<\/key><string>Interactive</);
  assert.equal(fs.existsSync(path.join(home, 'Library', 'LaunchAgents', `${PLUGIN_LABEL}.plist`)), true);
  assert.deepEqual(calls.map((c) => c.split(' ')[0]), ['print-disabled', 'bootout', 'bootstrap']);
  assert.equal((await installPluginAgent({ node: 'n', bin: 'b', env: {}, home: path.join(home, 'x'), dry: true })).dry_run, true);
  assert.equal(fs.existsSync(path.join(home, 'x')), false, 'a dry run writes nothing');
});

test('changedFixed: a skill, hook, agent or Desk tool schema that differs counts; docs, the version and Desk runtime code do not', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-fixed-'));
  const make = (name, version, files) => { const d = path.join(dir, `${name}-${version}`); plugin(d, name, version, { files }); return d; };
  const base = { 'skills/a/SKILL.md': 'same', 'hooks/h.cjs': 'same', 'agents/x.md': 'same', 'mcp/src/tools.js': 'v1', 'mcp/src/tool-schemas.js': 'v1', 'README.md': 'v1', 'artifacts/pack.bin': 'v1' };
  const oldDesk = make('desk', '1.0.0', base);
  assert.deepEqual(changedFixed(oldDesk, make('desk', '1.0.1', { ...base, 'mcp/src/tools.js': 'v2', 'README.md': 'v2', 'artifacts/pack.bin': 'v2', 'docs/x.md': 'new' }), 'desk'), [], 'a runtime-only Desk release is not a reason to restart');
  assert.deepEqual(changedFixed(oldDesk, make('desk', '1.0.2', { ...base, 'skills/a/SKILL.md': 'edited' }), 'desk'), ['skills/a/SKILL.md']);
  assert.deepEqual(changedFixed(oldDesk, make('desk', '1.0.3', { ...base, 'hooks/new.cjs': 'x' }), 'desk'), ['hooks/new.cjs'], 'a new hook counts');
  assert.deepEqual(changedFixed(oldDesk, make('desk', '1.0.4', { ...base, 'mcp/src/tool-schemas.js': 'v2' }), 'desk'), ['mcp/src/tool-schemas.js'], "a change to Desk's MCP tool schemas counts");
  const noAgent = { ...base }; delete noAgent['agents/x.md'];
  assert.deepEqual(changedFixed(oldDesk, make('desk', '1.0.5', noAgent), 'desk'), ['agents/x.md'], 'a removed agent counts');
  const other = { 'skills/a.md': 'x', 'hooks/h.cjs': 'x', 'tools/t.js': 'x', 'mcp/src/tool-schemas.js': 'x', 'README.md': 'x' };
  const o1 = make('cit', '0.1.0', other);
  assert.deepEqual(changedFixed(o1, make('cit', '0.1.1', { ...other, 'tools/t.js': 'changed', 'README.md': 'changed', 'mcp/src/tool-schemas.js': 'changed' }), 'cit'), [], 'a version bump, docs, a CLI and a file only Desk treats as fixed are nothing for another plugin');
  assert.deepEqual(changedFixed(o1, make('cit', '0.1.2', { ...other, 'hooks/h.cjs': 'changed' }), 'cit'), ['hooks/h.cjs'], 'any hook change counts for another plugin');
});

test('a newer release that changes nothing fixed per process is runtime-only: no update, nothing told', async () => {
  const ag = fakePluginCache({ 101: { desk: '3.2.154' } }, [{ spec: spec('desk', 'release'), name: 'desk', version: '3.2.167', files: { 'skills/s/SKILL.md': 'old text', 'mcp/src/new.js': 'runtime' } }]);
  const m = mac(ag);
  const r = await pass({ app: 'Fake Copilot' }, m.deps);
  assert.equal(r.decision.code, 'runtime-only');
  assert.deepEqual(m.told, []);
  assert.deepEqual(r.runtime_only.map((u) => [u.name, u.from, u.to]), [['desk', '3.2.154', '3.2.167']]);
  assert.match(m.logs[0], /a plugin update \(desk 3\.2\.154 → 3\.2\.167\): the newer release changes nothing a process fixes at its start/);
});

test("Desk's rule decides with the helper files live: body-only skill and hook script changes are runtime-only, descriptions and hook registration restart", async () => {
  const body = { 'skills/s/SKILL.md': SKILL('old', 'new body') };
  assert.deepEqual(await verdict(deskCase({ next: body, module: 'stub' })), { told: false, code: 'runtime-only' });
  assert.deepEqual(await verdict(deskCase({ next: { 'skills/s/SKILL.md': SKILL('new words') }, module: 'stub' })), { told: true, code: 'update' });
  assert.deepEqual(await verdict(deskCase({ next: { 'hooks/lib/helper.cjs': 'h2' }, module: 'stub' })), { told: false, code: 'runtime-only' });
  assert.deepEqual(await verdict(deskCase({ next: { 'hooks/copilot-hooks.json': '{"new":1}' }, module: 'stub' })), { told: true, code: 'update' });
});

test("without the helper files the loaded Desk still needs a restart for a skill body change, so Desk's rule says so too", async () => {
  assert.deepEqual(await verdict(deskCase({ helper: false, next: { 'skills/s/SKILL.md': SKILL('old', 'new body') }, module: 'stub' })), { told: true, code: 'update' });
});

test("no Desk module, or a module that throws or does not load, falls back to changedFixed", async () => {
  const body = { 'skills/s/SKILL.md': SKILL('old', 'new body') };
  assert.deepEqual(await verdict(deskCase({ next: body, module: null })), { told: true, code: 'update' }, 'changedFixed counts any skill change');
  const throws = 'export function changesPerProcess() { throw new Error("boom"); }\n';
  assert.deepEqual(await verdict(deskCase({ next: body, module: throws })), { told: true, code: 'update' });
  assert.deepEqual(await verdict(deskCase({ next: body, module: 'export const x = ;\n' })), { told: true, code: 'update' }, 'a module that does not load');
  const runtime = { 'mcp/src/new.js': 'runtime' };
  assert.deepEqual(await verdict(deskCase({ next: runtime, module: throws })), { told: false, code: 'runtime-only' }, 'the fallback still ignores Desk runtime');
});
