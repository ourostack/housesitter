import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

assert.equal(process.platform, 'darwin');
const pkg = fs.realpathSync(process.env.RELEASE_PACKAGE);
const source = fs.realpathSync(process.env.RELEASE_SOURCE);
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const version = JSON.parse(fs.readFileSync(path.join(pkg, 'package.json'))).version;
assert.equal(`v${version}`, process.env.RELEASE_TAG);
assert.ok(!pkg.startsWith(`${process.env.GITHUB_WORKSPACE}${path.sep}`));
assert.ok(!process.cwd().startsWith(`${process.env.GITHUB_WORKSPACE}${path.sep}`));
const modules = ['src/colima-disks.mjs', 'src/disk-prune.mjs'];
const hashes = Object.fromEntries(modules.map((file) => {
  const actual = hash(fs.readFileSync(path.join(pkg, file)));
  assert.equal(actual, hash(fs.readFileSync(path.join(source, file))));
  return [file, actual];
}));
console.log(JSON.stringify({ kind: 'installed', version, sha: process.env.RELEASE_SHA, pkg, cwd: process.cwd(), hashes }));
const { createThrowawayColimaProfile, readColimaJob } = await import(pathToFileURL(path.join(pkg, modules[0])));
const { buildSweep, realDiskDeps, realOpenFresh } = await import(pathToFileURL(path.join(pkg, modules[1])));
assert.equal(typeof createThrowawayColimaProfile, 'function');

const systemDirs = ['/Library/LaunchAgents', '/Library/LaunchDaemons',
  '/System/Library/LaunchAgents', '/System/Library/LaunchDaemons'];
const originalUserJobs = path.join(os.homedir(), 'Library', 'LaunchAgents');
const metadata = (file) => {
  const s = fs.lstatSync(file, { bigint: true });
  return Object.fromEntries(['dev', 'ino', 'birthtimeNs', 'ctimeNs', 'mtimeNs', 'size', 'blocks', 'mode'].map((k) => [k, String(s[k])]));
};
const jobSnapshot = () => [...systemDirs, originalUserJobs].map((dir) => {
  try {
    return [dir, metadata(dir), fs.readdirSync(dir).sort().map((name) => {
      const file = path.join(dir, name);
      try {
        const s = fs.lstatSync(file);
        const link = s.isSymbolicLink() ? fs.readlinkSync(file) : null;
        if (!name.endsWith('.plist')) return [name, metadata(file), link];
        let contents;
        try { contents = hash(fs.readFileSync(file)); } catch (e) { contents = { error: e.code }; }
        return [name, metadata(file), link, contents];
      } catch (e) { return [name, { error: e.code }]; }
    })];
  } catch (e) { return [dir, { error: e.code }]; }
});
const originalJobs = jobSnapshot();
fs.writeFileSync('system-jobs-before.json', JSON.stringify(originalJobs, null, 2));
console.log(JSON.stringify({ kind: 'system-inventory', folders: originalJobs.map(([dir, , entries]) =>
  ({ dir, entries: entries?.length ?? 0, plists: entries?.filter(([name]) => name.endsWith('.plist')).length ?? 0 })) }));

const plist = '<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>proof.unrelated</string><key>ProgramArguments</key><array><string>/usr/bin/true</string></array></dict></plist>';
const rows = [], observations = new Map();
process.on('exit', () => {
  fs.writeFileSync('system-jobs-after.json', JSON.stringify(jobSnapshot(), null, 2));
  fs.writeFileSync('observations.json', JSON.stringify([...observations.values()], null, 2));
  fs.writeFileSync('matrix.json', JSON.stringify(rows, null, 2));
});
let removalCalls = 0;
let realIncomplete;
const forbidden = () => { removalCalls++; assert.fail('A proof must never request removal'); };
const GIB = 1073741824;

async function trial(scope, kind, late = false, mode = 'ordinary') {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'colima-eligibility-'));
  const root = path.join(home, '.colima'), lima = path.join(root, '_lima'), disks = path.join(lima, '_disks');
  const agents = path.join(home, 'Library', 'LaunchAgents');
  fs.mkdirSync(disks, { recursive: true });
  fs.mkdirSync(agents, { recursive: true });
  fs.writeFileSync(path.join(agents, 'proof.unrelated.plist'), plist);
  const profile = kind === 'vault' ? 'sample-vault' : 'sample';
  const data = path.join(disks, `colima-${profile}`, 'datadisk'), instance = path.join(lima, `colima-${profile}`);
  const original = path.join(home, 'original-datadisk');
  const create = () => {
    fs.mkdirSync(instance);
    fs.mkdirSync(path.dirname(data));
    fs.writeFileSync(data, 'new inert eligibility fixture, not a disk image');
  };
  let grant;
  if (kind === 'vault') {
    let creations = 0;
    await assert.rejects(createThrowawayColimaProfile({ root, profile, create: () => { creations++; } }));
    assert.equal(creations, 0, 'Vault designation must reject before creation');
    create();
    const { dev, ino, birthtimeNs } = fs.lstatSync(data, { bigint: true });
    grant = Object.freeze({ profile, disposable: true, dev, ino, birthtimeNs });
  } else grant = await createThrowawayColimaProfile({ root, profile, create });
  const identity = metadata(data);
  for (const key of ['dev', 'ino', 'birthtimeNs']) assert.equal(String(grant[key]), identity[key]);
  // Only an empty directory just created above is removed; every data file is kept.
  fs.rmdirSync(instance);
  const permissions = new Map([[profile, grant]]), inventory = { complete: true, instances: [] }, effects = [];
  const scanned = new Set(), handles = [];
  let probes = 0, openProbes = 0, changed = false;
  const diskSnapshot = () => fs.readdirSync(path.dirname(data)).sort().map((name) => {
    const file = path.join(path.dirname(data), name);
    return [name, metadata(file), hash(fs.readFileSync(file))];
  }).concat(fs.existsSync(original) ? [['original-outside-candidate', metadata(original), hash(fs.readFileSync(original))]] : []);
  let expectedFiles = diskSnapshot();
  const change = () => {
    assert.equal(changed, false);
    changed = true;
    if (kind === 'stopped') fs.mkdirSync(instance);
    else if (kind === 'attached') fs.writeFileSync(path.join(path.dirname(data), 'in_use_by'), 'fixture attachment');
    else if (kind === 'unmarked' || kind === 'revoked') permissions.delete('sample');
    else if (kind === 'copied-grant') permissions.set('sample', Object.freeze({ ...grant }));
    else if (kind === 'replaced') {
      fs.renameSync(data, original);
      fs.writeFileSync(data, 'new replacement fixture; original is preserved');
    } else if (kind === 'other-instance') inventory.instances.push({ name: 'other', disks: ['colima-sample'] });
    else if (kind === 'incomplete-inventory') inventory.complete = false;
    else if (kind === 'open') handles.push(fs.openSync(data, 'r'));
    else if (kind === 'uncertain-job') fs.writeFileSync(path.join(agents, 'proof.uncertain.plist'), 'not a plist');
    else assert.fail(`Unknown mutation: ${kind}`);
    expectedFiles = diskSnapshot();
  };
  if (!['valid', 'vault'].includes(kind) && !late) change();
  const readJob = (file, until) => {
    scanned.add(path.dirname(file));
    const value = readColimaJob(file, until);
    if (scope === 'REAL-SYSTEM') {
      const s = fs.lstatSync(file);
      const strings = value ? JSON.stringify(value) : '';
      const flags = [
        !value && 'unreadable', s.isSymbolicLink() && 'symlink',
        value && !value.Program && !path.isAbsolute(value.ProgramArguments?.[0] || '') && 'no-absolute-program',
        /[$`]/.test(strings) && 'dynamic-value',
        /colima|limactl|docker/i.test(strings) && 'relevant-text',
      ].filter(Boolean);
      if (flags.length) observations.set(file, { file, flags, program: value?.Program, argv0: value?.ProgramArguments?.[0] });
    }
    return value;
  };
  const jobDirs = scope === 'CONTROL-NOT-REAL-SYSTEM' ? [agents] : [agents, originalUserJobs, ...systemDirs];
  const real = realDiskDeps({ home, volume: home, env: {}, readColimaPlist: readJob, colimaJobDirs: jobDirs });
  const protection = real.colima.protection;
  real.colima.protection = (...args) => {
    probes++;
    if (late && probes === 2) change();
    return protection(...args);
  };
  real.colima.simulation = { permissions, inventory, record: (name) => effects.push(name) };
  const deps = {
    ...real, usage: () => ({ free: 90 * GIB, size: 500 * GIB }),
    readSweep: () => ({}), writeSweep: () => {}, sweepLog: () => {},
    caches: () => [], buildOutputs: () => [], tandemCacheTemps: () => [], sessionScratch: () => [],
    idle: null, simulators: null, sessionImages: null, leakedClones: () => [], browserCopies: () => [],
    remove: forbidden, size: forbidden,
    openFresh: (...args) => { openProbes++; return realOpenFresh(...args); },
  };
  const began = Date.now();
  let result;
  const lstat = fs.lstatSync;
  const visited = new Set();
  fs.lstatSync = (dir, ...args) => {
    if (jobDirs.includes(dir)) visited.add(dir);
    return lstat(dir, ...args);
  };
  try {
    result = await buildSweep({ dry_run: mode === 'preview', if_due: mode === 'scheduled' }, deps);
    assert.deepEqual(diskSnapshot(), expectedFiles);
    for (const fd of handles) assert.ok(fs.fstatSync(fd).isFile());
  } finally {
    fs.lstatSync = lstat;
    for (const fd of handles) fs.closeSync(fd);
  }
  assert.equal(result.freed, 0);
  assert.deepEqual(result.removed, []);
  assert.equal(removalCalls, 0);
  const expectedHandoff = scope === 'CONTROL-NOT-REAL-SYSTEM' && kind === 'valid' && mode !== 'preview';
  const firstChecks = probes, firstOpenChecks = openProbes;
  if (scope === 'CONTROL-NOT-REAL-SYSTEM' || kind !== 'valid' || mode === 'preview') {
    assert.deepEqual(effects, expectedHandoff ? ['colima-sample'] : []);
  }
  if (late && scope === 'CONTROL-NOT-REAL-SYSTEM') {
    assert.equal(probes, 2, 'The late mutation must reach the second eligibility check');
    assert.equal(changed, true);
  }
  if (!effects.length && kind !== 'revoked' && kind !== 'unmarked' && kind !== 'copied-grant') assert.equal(permissions.get(profile), grant);
  const protectedBeforeScan = !late && ['stopped', 'attached', 'vault'].includes(kind);
  const expectedRetained = protectedBeforeScan || kind === 'open' || late ||
    (version === '0.6.275' && scope === 'REAL-SYSTEM') ? 0 : 1;
  assert.equal(result.colima?.retained_disks ?? 0, expectedRetained, 'Exact retained-data count');
  const expectedBytes = expectedRetained ? Number(fs.lstatSync(data, { bigint: true }).blocks) * 512 : 0;
  assert.equal(result.colima?.allocated_bytes ?? 0, expectedBytes, 'Exact allocated-byte count');
  if (!protectedBeforeScan && kind !== 'open') assert.equal(typeof result.colima?.incomplete, 'boolean');
  if (scope === 'REAL-SYSTEM' && kind === 'valid' && mode === 'ordinary') realIncomplete = result.colima.incomplete;
  const expectedIncomplete = protectedBeforeScan ? null : late || kind === 'uncertain-job' ? true :
    scope === 'REAL-SYSTEM' ? realIncomplete : kind === 'open' ? null : false;
  assert.equal(result.colima?.incomplete ?? null, expectedIncomplete, 'Uncertainty remains visible');
  if (scope === 'REAL-SYSTEM' && kind === 'valid') {
    assert.deepEqual(effects, !realIncomplete && mode !== 'preview' ? ['colima-sample'] : []);
  }
  if (scope === 'CONTROL-NOT-REAL-SYSTEM' && kind === 'valid') {
    assert.equal(result.colima.incomplete, false);
    assert.equal(firstChecks, 2);
    assert.equal(firstOpenChecks, 2);
  }
  if (late && kind === 'open') assert.equal(firstOpenChecks, 2, 'The late real handle was probed');
  if (scope === 'REAL-SYSTEM' && kind === 'valid' && version === '0.6.275') assert.equal(result.colima.incomplete, true);
  if (expectedHandoff) {
    assert.equal(permissions.has('sample'), false);
    permissions.set('sample', grant);
    const replay = await buildSweep({}, deps);
    assert.equal(replay.freed, 0);
    assert.deepEqual(replay.removed, []);
    assert.deepEqual(effects, ['colima-sample'], 'Consumed grant cannot be reused');
    assert.deepEqual(diskSnapshot(), expectedFiles);
  }
  const row = { scope, kind, late, mode, handoffs: effects.length, checks: firstChecks, handle_checks: firstOpenChecks,
    incomplete: result.colima?.incomplete ?? null, retained: result.colima?.retained_disks ?? 0,
    bytes: result.colima?.allocated_bytes ?? 0, freed: result.freed, removal_calls: removalCalls,
    unchanged_data: true, grant_identity: ['dev', 'ino', 'birthtimeNs'].map((k) => identity[k]).join(':'),
    job_dirs: jobDirs, folders_visited: [...visited], folders_with_read_jobs: [...scanned], elapsed_ms: Date.now() - began };
  if (scope === 'REAL-SYSTEM' && kind === 'valid' && version !== '0.6.275') {
    assert.ok(jobDirs.every((dir) => visited.has(dir)), 'All real system and actual user folders must be visited');
  }
  rows.push(row);
  console.log(JSON.stringify(row));
}

for (const mode of ['ordinary', 'preview', 'scheduled']) await trial('REAL-SYSTEM', 'valid', false, mode);
for (const kind of ['stopped', 'attached', 'vault', 'unmarked', 'revoked', 'copied-grant', 'replaced', 'other-instance', 'incomplete-inventory', 'open', 'uncertain-job']) {
  await trial('REAL-SYSTEM', kind);
}
await trial('CONTROL-NOT-REAL-SYSTEM', 'valid');
await trial('CONTROL-NOT-REAL-SYSTEM', 'vault');
for (const kind of ['stopped', 'attached', 'unmarked', 'revoked', 'copied-grant', 'replaced', 'other-instance', 'incomplete-inventory', 'open', 'uncertain-job']) {
  for (const late of [false, true]) await trial('CONTROL-NOT-REAL-SYSTEM', kind, late);
}
const afterJobs = jobSnapshot();
fs.writeFileSync('system-jobs-after.json', JSON.stringify(afterJobs, null, 2));
assert.deepEqual(afterJobs, originalJobs, 'Real job folders, metadata and contents must remain unchanged');
fs.writeFileSync('observations.json', JSON.stringify([...observations.values()], null, 2));
fs.writeFileSync('matrix.json', JSON.stringify(rows, null, 2));
const realValid = rows.filter((r) => r.scope === 'REAL-SYSTEM' && r.kind === 'valid' && r.mode !== 'preview');
const verdict = realValid.every((r) => r.handoffs === 1) ? 'ELIGIBLE-ON-REAL-SYSTEM' : 'NOT-ELIGIBLE-ON-REAL-SYSTEM';
console.log(JSON.stringify({ verdict, version, system_jobs_unchanged: true, removal_calls: removalCalls, observations: [...observations.values()] }));
const summary = [`## ${process.env.RELEASE_TAG}: ${verdict}`, `Commit: ${process.env.RELEASE_SHA}`,
  'Fresh installed package; inert files only; real system job folders unchanged. Zero removals and zero freed bytes.',
  '| Scope | Case | Late | Mode | Handoffs | Job checks | Incomplete | Retained |',
  '|---|---|---|---|---:|---:|---|---:|',
  ...rows.map((r) => `| ${r.scope} | ${r.kind} | ${r.late} | ${r.mode} | ${r.handoffs} | ${r.checks} | ${r.incomplete} | ${r.retained} |`)].join('\n');
fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
