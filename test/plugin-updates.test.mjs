// housesitter restart-copilot --plugin-updates: a fake sessions folder, a fake plugin cache and a pretend Mac decide
// when the agent is told about a plugin update. Nothing here needs the real app.
import './setup.mjs';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { changedFixed, cmpVersion, decide, findUpdates, installPluginAgent, loadedPlugins, newestReleases, pass, PLUGIN_LABEL, reasonFor } from '../src/plugin-updates.mjs';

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
    now: () => Date.parse('2026-11-15T16:00:00Z'), appDir: () => BUNDLE, ps: async () => (running ? procs : []), appExe: async () => 'fake', startedAt: async () => 5,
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

test('decide: tells about a waiting release once, and says why when there is nothing to tell', () => {
  const base = { appRunning: true, updates: [{ name: 'desk', from: '1', to: '2' }] };
  assert.equal(decide(base).action, 'tell');
  assert.equal(decide({ ...base, appRunning: false }).code, 'app-not-running');
  assert.equal(decide({ ...base, updates: [] }).code, 'current');
  assert.equal(decide({ ...base, told: { desk: '2' } }).code, 'told');
  assert.equal(decide({ ...base, told: { desk: '1.9' } }).action, 'tell', 'a newer release than the one told');
});

test('pass: tells the agent once per release, restarts nothing, and tries again when the notice did not arrive', async () => {
  const ag = fakePluginCache({ 101: { desk: '3.2.154' }, 102: { desk: '3.2.167' }, 900: { desk: '1.0.0' } }, [{ spec: spec('desk', 'release'), name: 'desk', version: '3.2.167' }]);
  const m = mac(ag, { reach: false });
  const lost = await pass({ app: 'Fake Copilot' }, m.deps);
  assert.deepEqual([lost.told, m.saved], [false, []], 'an undelivered notice is not recorded as told');
  assert.match(m.logs[0], /could not tell the agent: no answer/);
  m.reach = true;
  const r = await pass({ app: 'Fake Copilot' }, m.deps);
  assert.equal(r.told, true);
  assert.equal(r.loaded_processes, 2, 'the terminal CLI (pid 900) is not the app and is not counted');
  assert.match(m.told[1], /desk 3\.2\.154 → 3\.2\.167.*Changed: desk: skills\/s\/SKILL\.md\. Nothing was restarted/);
  assert.deepEqual(m.state, { told: { desk: '3.2.167' } });
  assert.equal((await pass({ app: 'Fake Copilot' }, m.deps)).decision.code, 'told');
  assert.equal(m.told.length, 2);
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
