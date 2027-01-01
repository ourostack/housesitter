import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, createHmac, generateKeyPairSync } from 'node:crypto';
import { mock } from 'node:test';

const pkg = path.resolve(process.env.PROOF_PACKAGE);
const source = path.resolve(process.env.PROOF_SOURCE);
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'consumer-2069-')));
const load = (base, file) => import(pathToFileURL(path.join(base, file)));
const say = (scenario, observation) => console.log(JSON.stringify({ release: process.env.RELEASE, scenario, ...observation }));
let failures = 0;
async function observe(name, fn) {
  try { await fn(); } catch (e) { failures++; say(name, { error: e.stack }); }
}
process.env.HOME = path.join(root, 'home');
process.env.XDG_CONFIG_HOME = path.join(root, 'config');
fs.mkdirSync(process.env.HOME);
console.log(execFileSync(process.execPath, [path.join(pkg, 'bin', 'housesitter.mjs'), '--version'], { encoding: 'utf8' }).trim());

await observe('missing-program', async () => {
  const { agentReport } = await load(pkg, 'src/check-in.mjs');
  const home = path.join(root, 'agent'), file = path.join(home, 'answered.json');
  for (const name of ['birch', 'cedar']) fs.mkdirSync(path.join(home, 'AgentBundles', `${name}.ouro`), { recursive: true });
  const gone = () => ({ status: null, error: Object.assign(new Error('fictional missing program'), { code: 'ENOENT' }) });
  const ready = (_, args) => ({ status: 0, stdout: JSON.stringify({ data: { agent: args[2], ready: true, daemon_running: true } }) });
  const ask = (run, name = 'Birch') => agentReport(name, { home, run, file });
  say('never-installed', { report: ask(gone) });
  say('answered', { report: ask(ready) });
  say('missing-after-answer', { report: ask(gone) });
  say('other-agent-missing', { report: ask(gone, 'Cedar') });
  say('status-timeout', { report: ask(() => ({ status: null, error: Object.assign(new Error('fictional slow status'), { code: 'ETIMEDOUT' }) })) });
  fs.rmSync(path.join(home, 'AgentBundles', 'birch.ouro'), { recursive: true });
  say('removed-agent', { report: ask(gone) });
});

await observe('worker', async () => {
  const { default: worker, House } = await load(source, 'push/worker.mjs');
  const { agentReport } = await load(pkg, 'src/check-in.mjs');
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  for (const scenario of ['silence', 'unknown', 'short-negative', 'sustained-negative', 'one-ready', 'interrupted-negative', 'missing-program']) {
    mock.timers.enable({ apis: ['Date'], now: 1800000000000 });
    const objects = new Map(), calls = [];
    const env = { AGENT_NOTICES: 'on', SEAL: 'fictional isolated proof seal', APNS_KEY_ID: 'FIXTURE123', APNS_TEAM_ID: 'FIXTURE123', APNS_KEY_P8: privateKey.export({ type: 'pkcs8', format: 'pem' }) };
    env.HOUSES = { idFromName: String, get(id) {
      if (!objects.has(id)) {
        const kept = new Map(), obj = { at: null };
        let gate = Promise.resolve();
        obj.house = new House({ blockConcurrencyWhile: fn => (gate = gate.then(fn)), storage: {
          get: async k => structuredClone(Array.isArray(k) ? new Map(k.filter(x => kept.has(x)).map(x => [x, kept.get(x)])) : kept.get(k)),
          put: async (k, v) => { for (const [key, value] of typeof k === 'string' ? [[k, v]] : Object.entries(k)) kept.set(key, value); },
          setAlarm: async at => { obj.at = at; }, deleteAll: async () => { kept.clear(); obj.at = null; },
        } }, env);
        objects.set(id, obj);
      }
      return { fetch: (url, options) => objects.get(id).house.fetch(new Request(url, options)) };
    } };
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url, options) => { calls.push({ at: Date.now(), kind: options.headers['apns-collapse-id'] }); return new Response(); };
    try {
      const post = (url, body) => worker.fetch(new Request(url, { method: 'POST', body: body && JSON.stringify(body), headers: { 'content-type': 'application/json' } }), env);
      const address = (await (await post('https://push.example/phones', { token: 'ab'.repeat(32) })).json()).address;
      const here = address.replace('example/', 'example/here/');
      const mac = `https://push.example/here/${createHash('sha256').update(new URL(address).pathname.slice(1)).digest('hex')}`;
      const report = async (id, ready) => {
        const copy = id.repeat(32), proof = createHmac('sha256', new URL(address).pathname.slice(1)).update(`agent:${copy}`).digest('hex');
        const response = await post(mac, { agent: 'a'.repeat(32), copy, proof, ready });
        if (response.status >= 400) throw new Error(`report refused ${response.status}`);
      };
      const due = async () => { for (const obj of objects.values()) for (let i = 0; obj.at !== null && obj.at <= Date.now() && i < 12; i++) { obj.at = null; await obj.house.alarm(); } };
      await post(here); await report('1', true); await report('2', true);
      const home = path.join(root, `outage-${scenario}`), file = path.join(home, 'answered.json');
      fs.mkdirSync(path.join(home, 'AgentBundles', 'birch.ouro'), { recursive: true });
      agentReport('Birch', { home, file, run: () => ({ status: 0, stdout: JSON.stringify({ data: { agent: 'birch', ready: true, daemon_running: true } }) }) });
      for (let minute = 0; minute < 25; minute++) {
        await post(here);
        if (scenario === 'unknown') { await report('1', null); await report('2', null); }
        if (scenario === 'short-negative') { await report('1', minute < 3 ? false : true); await report('2', minute < 3 ? false : true); }
        if (scenario === 'sustained-negative') { await report('1', false); await report('2', false); }
        if (scenario === 'one-ready') { await report('1', false); await report('2', true); }
        if (scenario === 'interrupted-negative' && (minute < 3 || minute > 20)) { await report('1', false); await report('2', false); }
        if (scenario === 'missing-program') {
          const answer = agentReport('Birch', { home, file, run: () => ({ status: null, error: Object.assign(new Error('fictional missing program'), { code: 'ENOENT' }) }) });
          if (answer) { await report('1', answer.ready); await report('2', answer.ready); }
        }
        await due(); mock.timers.tick(60000); await due();
      }
      say(scenario, { noticesBeforeRecovery: calls.map(x => x.kind), noticeMinutes: calls.map(x => (x.at - 1800000000000) / 60000) });
      await report('1', true); await due(); mock.timers.tick(60000); await due(); await due();
      say(`${scenario}-recovery`, { notices: calls.map(x => x.kind) });
    } finally { globalThis.fetch = originalFetch; mock.timers.reset(); }
  }
});

await observe('checkout-cleanup', async () => {
  if (process.env.RELEASE === 'v0.6.314') {
    say('checkout-not-selected', { reason: 'The last unfixed release for this cleanup comparison is v0.6.317' });
    return;
  }
  const { hygiene, HYGIENE, realHygieneDeps } = await load(pkg, 'src/worktree-hygiene.mjs');
  const env = { ...process.env, GIT_AUTHOR_NAME: 'Fixture', GIT_COMMITTER_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' };
  const g = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  for (const scenario of ['plain', 'closed', 'empty-remote', 'partial-clone', 'large-request', 'open', 'fork', 'dirty', 'active', 'unpublished', 'unavailable']) {
    const home = path.join(root, `cleanup-${scenario}`), repo = path.join(home, 'code', 'sample'), origin = path.join(home, 'origin.git');
    fs.mkdirSync(home);
    g(home, 'init', '-q', '--bare', '-b', 'main', origin);
    g(home, 'clone', '-q', origin, repo);
    fs.writeFileSync(path.join(repo, 'a'), 'main'); g(repo, 'add', '.'); g(repo, 'commit', '-qm', 'main'); g(repo, 'push', '-q', 'origin', 'main'); g(repo, 'remote', 'set-head', 'origin', 'main');
    g(repo, 'checkout', '-qb', 'review'); fs.writeFileSync(path.join(repo, 'a'), 'older'); g(repo, 'commit', '-qam', 'older');
    const older = g(repo, 'rev-parse', 'HEAD');
    const olderCommits = [older];
    if (scenario === 'large-request') for (let i = 0; i < 20; i++) {
      fs.writeFileSync(path.join(repo, 'a'), `older-${i}`); g(repo, 'commit', '-qam', `older-${i}`);
      olderCommits.push(g(repo, 'rev-parse', 'HEAD'));
    }
    fs.writeFileSync(path.join(repo, 'a'), 'newer'); g(repo, 'commit', '-qam', 'newer'); const head = g(repo, 'rev-parse', 'HEAD');
    g(repo, 'push', '-q', 'origin', 'HEAD:refs/pull/7/head'); g(repo, 'checkout', '-q', 'main'); g(repo, 'branch', '-D', 'review');
    const dir = path.join(home, 'review-checkout'); g(repo, 'worktree', 'add', '-q', '--detach', dir, older);
    const dirs = [dir];
    for (const [i, sha] of olderCommits.slice(1).entries()) {
      const next = path.join(home, `review-${i}`); g(repo, 'worktree', 'add', '-q', '--detach', next, sha); dirs.push(next);
    }
    if (scenario === 'dirty') fs.writeFileSync(path.join(dir, 'unsaved'), 'retain me');
    if (scenario === 'partial-clone') { g(repo, 'config', 'remote.origin.promisor', 'true'); g(repo, 'config', 'remote.origin.partialclonefilter', 'blob:none'); }
    const questions = [], logs = [];
    const git = (cwd, args, options = {}) => {
      if (args[0] === 'remote') return { status: 0, stdout: 'origin\thttps://github.com/fixture/sample.git (fetch)\norigin\thttps://github.com/fixture/sample.git (push)\n' + (['empty-remote', 'partial-clone'].includes(scenario) ? 'https://example.invalid/empty\t (fetch)\nhttps://example.invalid/empty\t (push)\n' : '') };
      const r = spawnSync('git', ['-C', cwd, ...args], { ...options, env, encoding: 'utf8' }); return { status: r.status, stdout: r.stdout || '' };
    };
    const runGh = args => {
      if (args[0] === 'pr') return { status: 0, stdout: '[]' };
      if (args[1] !== 'graphql') return { status: 0, stdout: JSON.stringify({ full_name: 'fixture/sample', node_id: 'R_fixture' }) };
      const query = args.find(a => a.startsWith('query=')) || '';
      const names = [...query.matchAll(/c(\d+): object\(oid: "([a-f0-9]{40})"\)/g)];
      questions.push(names.length);
      if (scenario === 'unavailable' || (scenario === 'large-request' && names.length > 10)) return { status: 1, stdout: '' };
      const repository = { id: 'R_fixture', nameWithOwner: 'fixture/sample' }, data = { repository };
      for (const [, i, sha] of names) {
        const nodes = scenario === 'unpublished' ? [] : [{ number: 7, state: scenario === 'open' ? 'OPEN' : scenario === 'closed' ? 'CLOSED' : 'MERGED', headRefName: 'review', headRefOid: head, repository: { nameWithOwner: scenario === 'fork' ? 'another/sample' : 'fixture/sample' } }];
        repository[`c${i}`] = scenario === 'unpublished' ? null : { oid: sha, associatedPullRequests: { nodes, pageInfo: { hasNextPage: false } } };
        data[`s${i}`] = { nodes, pageInfo: { hasNextPage: false } };
      }
      return { status: 0, stdout: JSON.stringify({ data }) };
    };
    const deps = realHygieneDeps({
      home, copilotHome: path.join(home, '.copilot'), state: path.join(home, 'state'), git, runGh, hung: new Set(), gitCommon: () => path.join(repo, '.git'), fetch: () => {}, canon: p => path.resolve(p),
      q: async sql => scenario === 'active' && sql.includes('JOIN workspaces') ? [{ p: dir, sid: 'fixture-active' }] : [],
      open: () => false, quietSince: () => true, dirty: p => Boolean(g(p, 'status', '--porcelain')), protectedDirect: () => null, size: () => 0, drains: () => new Set(),
      remove: (r, p) => git(r, ['worktree', 'remove', p]).status === 0,
    });
    Object.assign(deps, { cwdHeld: () => false, log: entry => logs.push(entry) });
    await hygiene(HYGIENE, deps, { now: Date.now(), dry: false });
    say(`checkout-${scenario}`, { retained: dirs.filter(p => fs.existsSync(p)).length, total: dirs.length, questions, removalReasons: logs.map(x => x.why) });
  }
});

say('completion', { failures });
fs.rmSync(root, { recursive: true, force: true });
if (failures) process.exitCode = 1;
