import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';

const pkg = process.env.RELEASE_PACKAGE;
const version = JSON.parse(fs.readFileSync(path.join(pkg, 'package.json'))).version;
const mode = process.argv[2];
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'release-comparison-'));
const output = process.env.PROOF_OUTPUT;
const record = (value) => {
  const row = { version, mode, ...value };
  console.log(JSON.stringify(row));
  if (output) fs.appendFileSync(output, JSON.stringify(row) + '\n');
};
const load = (name) => import(pathToFileURL(path.join(pkg, 'src', name)));
const gitReal = spawnSync('/usr/bin/which', ['git'], { encoding: 'utf8' }).stdout.trim();
const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 'Release comparison', GIT_AUTHOR_EMAIL: 'comparison@example.invalid', GIT_COMMITTER_NAME: 'Release comparison', GIT_COMMITTER_EMAIL: 'comparison@example.invalid' };
const git = (cwd, args) => {
  const r = spawnSync(gitReal, args, { cwd, env: gitEnv, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};

async function deployCase(kind) {
  const { deploy, currentLink, renderDeploy } = await load('deploy.mjs');
  const remote = path.join(root, 'remote'), home = path.join(root, 'home'), clone = path.join(root, 'clone');
  fs.mkdirSync(remote);
  fs.mkdirSync(home);
  git(remote, ['init', '-q', '-b', 'main']);
  function publish(v) {
    fs.mkdirSync(path.join(remote, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(remote, 'bin', 'housesitter.mjs'), `if(process.argv.includes('--version')) console.log('${v}');\n`);
    fs.writeFileSync(path.join(remote, 'package.json'), JSON.stringify({ name: 'synthetic-release', version: v, private: true, type: 'module' }));
    git(remote, ['add', '.']);
    git(remote, ['-c', 'commit.gpgsign=false', 'commit', '-qm', `synthetic release ${v}`]);
    git(remote, ['tag', `v${v}`]);
  }
  publish('0.9.0');
  git(root, ['clone', '-q', remote, clone]);
  const common = { name: 'housesitter', clone, home, uid: process.getuid(), why: 'Disposable release comparison', launchctl: () => ({ code: 0, stdout: '', stderr: '' }) };
  const first = await deploy({ ...common, ref: 'v0.9.0' });
  assert.equal(first.ok, true, JSON.stringify(first));
  const before = fs.readlinkSync(currentLink('housesitter', home));
  publish('0.10.0');
  const tools = path.dirname(process.execPath);
  const progress = path.join(root, 'progress.jsonl');
  const wrapper = `#!${process.execPath}
import fs from 'node:fs'; import {spawnSync} from 'node:child_process';
const args=process.argv.slice(2), name=process.argv[1].split('/').pop();
const slow=(name==='git' && args.includes('archive') && ${JSON.stringify(kind)}.includes('archive')) || (name==='npm' && ${JSON.stringify(kind)}.includes('npm'));
if(slow){
 fs.appendFileSync(${JSON.stringify(progress)},JSON.stringify({name,event:'started',at:Date.now()})+'\\n');
 const timer=setInterval(()=>fs.appendFileSync(${JSON.stringify(progress)},JSON.stringify({name,event:'working',at:Date.now()})+'\\n'),30000);
 await new Promise(resolve=>setTimeout(resolve,${kind.startsWith('hung') ? 3600000 : kind === 'archive' ? 660000 : 1260000}));
 clearInterval(timer);
 fs.appendFileSync(${JSON.stringify(progress)},JSON.stringify({name,event:'finished',at:Date.now()})+'\\n');
}
if(name==='npm') process.exit(0);
const r=spawnSync(${JSON.stringify(gitReal)},args,{stdio:'inherit'}); process.exit(r.status??1);
`;
  for (const command of ['git', 'npm']) fs.writeFileSync(path.join(tools, command), wrapper, { mode: 0o700 });
  process.env.PATH = `${tools}:${process.env.PATH}`;
  const start = Date.now();
  const result = await deploy({ ...common, ref: 'v0.10.0', ...(kind.startsWith('hung') ? { stepMs: 1800 } : {}) });
  const elapsedMs = Date.now() - start;
  const events = fs.existsSync(progress) ? fs.readFileSync(progress, 'utf8').trim().split('\n').map(JSON.parse) : [];
  const persistedLog = fs.readFileSync(path.join(home, 'Library', 'Logs', 'housesitter', 'deploys.jsonl'), 'utf8').trim().split('\n').map(JSON.parse).at(-1);
  record({ case: kind, elapsedMs, result, persistedLog, rendered: renderDeploy(result), events, liveUnchanged: fs.readlinkSync(currentLink('housesitter', home)) === before });
  assert.ok(events.some((e) => e.event === 'started'), 'the intended slow command must run');
  if (kind.startsWith('hung')) {
    assert.equal(result.ok, false);
    assert.match(JSON.stringify(result), /ran out of time.*(?:minutes|seconds)/);
    assert.equal(persistedLog.detail, result.detail);
    assert.equal(persistedLog.removed, true);
    assert.equal(fs.readlinkSync(currentLink('housesitter', home)), before);
    assert.ok(elapsedMs >= 1700 && elapsedMs < 30000);
  } else if (version === '0.6.309') {
    assert.equal(result.ok, false);
    assert.match(JSON.stringify(result), /ETIMEDOUT/);
    assert.equal(fs.readlinkSync(currentLink('housesitter', home)), before);
  } else {
    assert.equal(result.ok, true);
    assert.equal(result.version, '0.10.0');
    assert.ok(elapsedMs >= (kind === 'archive' ? 660000 : 1260000));
    assert.ok(events.some((e) => e.event === 'finished'));
  }
}

async function logs() {
  const { realDiskDeps, realOpenFresh, realOpenAmong } = await load('disk-prune.mjs');
  for (const lateWriter of [false, true]) {
    const home = fs.mkdtempSync(path.join(root, 'logs-')), dir = path.join(home, '.local', 'agency', 'logs', 'session_1');
    fs.mkdirSync(dir, { recursive: true });
    const files = Array.from({ length: 120 }, (_, i) => path.join(dir, `${String(i).padStart(3, '0')}.log`));
    const bytes = files.map((_, i) => Buffer.from(`synthetic line ${i}\n`.repeat(2000)));
    files.forEach((f, i) => fs.writeFileSync(f, bytes[i]));
    let scans = 0, copies = 0, fd = null;
    const scanTimes = [], target = files[80];
    const measured = (fn) => (...args) => {
      scans++;
      const start = Date.now(), value = fn(...args);
      scanTimes.push(Date.now() - start);
      return value;
    };
    const deps = realDiskDeps({ home, openFresh: measured(realOpenFresh), ...(realOpenAmong ? { openAmong: measured(realOpenAmong) } : {}) });
    const write = fs.writeFileSync;
    fs.writeFileSync = function (f, ...args) {
      const r = write.call(this, f, ...args);
      if (String(f).endsWith('.tmp') && ++copies === 60 && lateWriter) fd = fs.openSync(target, 'a');
      return r;
    };
    const start = Date.now();
    const failures = [];
    try {
      if (deps.gzipLogs) {
        const results = deps.gzipLogs(files);
        for (const [file, value] of results) if (value?.error) failures.push({ name: path.basename(file), ...value });
      } else {
        for (const file of files) {
          try { deps.gzipLog(file); } catch (e) { failures.push({ name: path.basename(file), error: e.message }); }
        }
      }
    } finally { fs.writeFileSync = write; }
    const elapsedMs = Date.now() - start;
    try {
      if (lateWriter) {
        assert.notEqual(fd, null, 'the writer must open during compression');
        assert.deepEqual(fs.readFileSync(target), bytes[80]);
        assert.equal(fs.existsSync(`${target}.gz`), false);
        fs.writeSync(fd, 'written after compression\n');
        assert.ok(fs.readFileSync(target, 'utf8').endsWith('written after compression\n'));
      }
      for (let i = 0; i < files.length; i++) {
        if (lateWriter && i === 80) continue;
        assert.equal(fs.existsSync(files[i]), false);
        assert.deepEqual(zlib.gunzipSync(fs.readFileSync(`${files[i]}.gz`)), bytes[i]);
      }
      record({ case: lateWriter ? 'writer-during-compression' : 'quiet-logs', logs: 120, scans, scanTimes, elapsedMs, compressed: lateWriter ? 119 : 120, identical: true, writerRetainedAndWritable: lateWriter, failures });
      if (version === '0.6.310') assert.ok(scans >= 239);
      else assert.ok(scans <= 4);
    } finally { if (fd !== null) fs.closeSync(fd); }
  }
}

function cli() {
  const preloader = `
import child from 'node:child_process'; import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
const exists=fs.existsSync;
fs.existsSync=(p)=>String(p).endsWith('/tailscale') ? p==='/usr/local/bin/tailscale' : exists(p);
child.spawnSync=(file,args)=>{
 fs.appendFileSync(process.env.PROOF_CALLS,JSON.stringify({file,args})+'\\n');
 if(file==='/bin/launchctl') return {status:args[0]==='print'?113:0,stdout:'',stderr:''};
 if(file==='/usr/bin/profiles') return {status:0,stdout:'MDM enrollment: No',stderr:''};
 if(file==='/usr/bin/pmset') return {status:0,stdout:'',stderr:''};
 if(file==='/usr/bin/ssh') return {status:0,stdout:JSON.stringify({ok:true,result:{}}),stderr:''};
 if(String(file).endsWith('/tailscale')) return {status:0,stdout:JSON.stringify({Self:{HostName:'synthetic-mac',DNSName:'synthetic-mac.example.invalid.'},Peer:{}}),stderr:''};
 throw new Error('unexpected child process: '+file);
};
child.execFileSync=(file,args)=>{ if(file==='/bin/launchctl') return ''; throw new Error('unexpected exec: '+file); };
child.execFile=(file,args,opts,done)=>{
 if(typeof opts==='function') done=opts;
 fs.appendFileSync(process.env.PROOF_CALLS,JSON.stringify({file,args})+'\\n');
 if(file!=='/bin/launchctl') throw new Error('unexpected async exec: '+file);
 if(args[0]==='print') return done(Object.assign(new Error('not found'),{code:113}),'','Could not find service');
 done(null,'','');
};
child.spawn=()=>{throw new Error('unexpected asynchronous process')};
globalThis.fetch=()=>{throw new Error('network is forbidden in this comparison')};
syncBuiltinESMExports();`;
  const run = (name, args, { mac, setup, existingHome } = {}) => {
    const home = existingHome || fs.mkdtempSync(path.join(root, 'cli-')), calls = path.join(home, 'calls.jsonl');
    fs.mkdirSync(path.join(home, '.Trash'), { recursive: true });
    fs.writeFileSync(calls, '');
    const config = path.join(home, 'config.json');
    if (mac !== undefined) fs.writeFileSync(config, JSON.stringify({ macs: { studio: mac } }));
    const cleanup = setup?.(home);
    const r = spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(preloader)}`, path.join(pkg, 'bin', 'housesitter.mjs'), ...args], {
      encoding: 'utf8', timeout: 60000,
      env: { ...process.env, HOME: home, XDG_CONFIG_HOME: path.join(home, '.config'), HOUSESITTER_CONFIG: mac !== undefined ? config : path.join(home, '.config', 'housesitter', 'config.json'), PROOF_CALLS: calls, NO_COLOR: '1' },
    });
    const answer = { case: name, status: r.status, stdout: r.stdout, stderr: r.stderr, calls: fs.readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse), agentExists: fs.existsSync(path.join(home, 'Library', 'LaunchAgents', 'bot.ouro.housesitter.watch-kvm.studio.plist')), stateExists: fs.existsSync(path.join(home, '.config', 'housesitter')) };
    if (cleanup) cleanup();
    record(answer);
    assert.equal(r.error, undefined);
    return { ...answer, home };
  };
  for (const json of [false, true]) {
    const r = run(`first-uninstall${json ? '-json' : ''}`, ['fleet', 'check-in', '--uninstall', ...(json ? ['--json'] : [])]);
    if (version === '0.6.311') {
      assert.equal(r.status, 1);
      assert.match(r.stderr + r.stdout, /ENOENT/);
    } else {
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stateExists, false);
      assert.equal(r.calls.filter((c) => c.args[0] !== 'print').length, 0);
      if (json) assert.equal(JSON.parse(r.stdout).nothing_installed, true);
      else assert.match(r.stdout, /Nothing to uninstall/i);
    }
    const again = run(`repeat-uninstall${json ? '-json' : ''}`, ['fleet', 'check-in', '--uninstall', ...(json ? ['--json'] : [])], { existingHome: r.home });
    assert.equal(again.status, version === '0.6.311' ? 1 : 0, again.stderr);
  }
  const unreadable = run('uninstall-unreadable-settings', ['fleet', 'check-in', '--uninstall'], { setup(home) {
    const dir = path.join(home, '.config', 'housesitter');
    fs.mkdirSync(dir, { recursive: true });
    fs.chmodSync(dir, 0);
    return () => fs.chmodSync(dir, 0o700);
  } });
  assert.equal(unreadable.status, 1);
  assert.doesNotMatch(unreadable.stdout, /Nothing to uninstall/);
  const existing = run('uninstall-existing-settings', ['fleet', 'check-in', '--uninstall', '--json'], { setup(home) {
    fs.mkdirSync(path.join(home, '.config', 'housesitter'), { recursive: true });
  } });
  assert.equal(existing.status, 0, existing.stderr);
  assert.notEqual(JSON.parse(existing.stdout).nothing_installed, true);
  const kvm = { endpoints: [{ url: 'https://kvm.example.invalid' }] };
  const notify = { kind: 'ntfy', url: 'https://ntfy.example.invalid/synthetic' };
  for (const [name, mac] of [['no-kvm', {}], ['bad-kvm', { kvm: { endpoints: [{ url: 'bad' }] } }], ['no-notify', { kvm }], ['bad-notify', { kvm, notify: { kind: 'ntfy', url: 'not a URL' } }], ['with-notify', { kvm, notify }], ['outbox-only', { outbox: { gist: 'synthetic' }, notify }]]) {
    for (const json of [false, true]) {
      const r = run(`watch-${name}${json ? '-json' : ''}`, ['watch-kvm', 'studio', '--install', ...(json ? ['--json'] : [])], { mac });
      if (version === '0.6.311') {
        assert.equal(r.status, 0, r.stderr);
        assert.equal(r.agentExists, true);
        if (!json && name === 'no-notify') assert.match(r.stdout, /one message if/);
      } else if (name === 'no-kvm' || name === 'bad-kvm') {
        assert.notEqual(r.status, 0);
        assert.equal(r.agentExists, false);
        assert.match(r.stderr + r.stdout, /adopt/i);
      } else {
        assert.equal(r.status, 0, r.stderr);
        assert.equal(r.agentExists, true);
        const tells = name === 'with-notify' || name === 'outbox-only';
        if (json) assert.equal(JSON.parse(r.stdout).tells, tells);
        else if (!tells) {
          assert.match(r.stdout, /(?:no|without).*ntfy/i);
          assert.doesNotMatch(r.stdout, /one message if/);
        }
      }
      if (r.agentExists && !json) {
        const removed = run(`uninstall-watch-${name}`, ['watch-kvm', 'studio', '--uninstall'], { existingHome: r.home, mac });
        assert.equal(removed.status, ['no-kvm', 'bad-kvm', 'outbox-only'].includes(name) ? 1 : 0, removed.stderr);
        assert.equal(removed.agentExists, false);
      }
    }
  }
}

try {
  record({ case: 'identity', packageVersion: version, platform: process.platform });
  if (mode === 'deploy' || mode === 'deploy-short') {
    const kinds = mode === 'deploy-short' ? ['hung-archive', 'hung-npm'] : ['archive', 'npm', ...(version === '0.6.309' ? [] : ['hung-archive', 'hung-npm'])];
    const results = await Promise.allSettled(kinds.map((kind) => new Promise((resolve, reject) => {
      const tools = fs.mkdtempSync(path.join(root, 'tools-')), node = path.join(tools, 'node');
      fs.copyFileSync(process.execPath, node);
      fs.chmodSync(node, 0o700);
      const child = spawn(node, [fileURLToPath(import.meta.url), kind], { stdio: 'inherit', env: { ...process.env, HOME: fs.mkdtempSync(path.join(root, 'worker-home-')) } });
      child.once('error', reject);
      child.once('exit', (code) => code === 0 ? resolve() : reject(new Error(`${kind} exited ${code}`)));
    })));
    assert.deepEqual(results.filter((r) => r.status === 'rejected').map((r) => String(r.reason)), []);
  } else if (['archive', 'npm', 'hung-archive', 'hung-npm'].includes(mode)) await deployCase(mode);
  else if (mode === 'logs') await logs();
  else if (mode === 'cli') cli();
  else throw new Error(`Unknown comparison ${mode}`);
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
