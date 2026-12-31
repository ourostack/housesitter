import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createThrowawayColimaProfile, readColimaJob } from '../src/colima-disks.mjs';
import { buildSweep, realDiskDeps, realOpenFresh } from '../src/disk-prune.mjs';
import { agentPlist, SWEEP } from '../src/recovery.mjs';

const GIB = 1073741824;
const unrelated = { Label: 'test.unrelated', ProgramArguments: ['/usr/bin/true'], RunAtLoad: true };
const xml = (v) => {
  const text = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  if (typeof v === 'string') return `<string>${text(v)}</string>`;
  if (typeof v === 'boolean') return v ? '<true/>' : '<false/>';
  if (typeof v === 'number') return `<integer>${v}</integer>`;
  if (Array.isArray(v)) return `<array>${v.map(xml).join('')}</array>`;
  return `<dict>${Object.entries(v).map(([k, x]) => `<key>${text(k)}</key>${xml(x)}`).join('')}</dict>`;
};

function fixture(t) {
  if (process.platform !== 'darwin') {
    const lstat = fs.lstatSync;
    t.mock.method(fs, 'lstatSync', (...args) => {
      const s = lstat(...args);
      // Non-Mac device/birth times are not Mac evidence; use synthetic identity metadata here.
      if (s && args[1]?.bigint) { s.dev = 1n; s.birthtimeNs += 1000000000n; }
      return s;
    });
  }
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'disk-report-'));
  const root = path.join(home, '.colima'), lima = path.join(root, '_lima'), disks = path.join(lima, '_disks');
  const agents = path.join(home, 'Library', 'LaunchAgents'), jobs = new Map(), permissions = new Map(), effects = [];
  fs.mkdirSync(disks, { recursive: true });
  fs.mkdirSync(agents, { recursive: true });
  const job = (name, value) => {
    const file = path.join(agents, `${name}.plist`);
    fs.writeFileSync(file, value ? `<?xml version="1.0"?><plist version="1.0">${xml(value)}</plist>` : 'unreadable plist');
    jobs.set(file, value);
    return file;
  };
  const disk = (profile) => {
    const dir = path.join(disks, `colima-${profile}`);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'datadisk'), 'synthetic test data');
    return dir;
  };
  const create = async (profile) => {
    fs.mkdirSync(path.join(lima, `colima-${profile}`));
    disk(profile);
  };
  const designate = async (profile) => {
    const grant = await createThrowawayColimaProfile({ root, profile, create });
    permissions.set(profile, grant);
    return grant;
  };
  // Model deletion of profile metadata, never a disk or a real Colima profile.
  const orphan = (profile) => fs.rmdirSync(path.join(lima, `colima-${profile}`));
  const real = realDiskDeps({
    home, volume: home, env: {}, colimaJobDirs: [agents],
    readColimaPlist: process.platform === 'darwin' ? readColimaJob : (file) => jobs.get(file) ?? null,
  });
  const handles = { value: false };
  const d = {
    ...real, usage: () => ({ free: 90 * GIB, size: 500 * GIB }),
    readSweep: () => ({}), writeSweep: () => {}, sweepLog: () => {},
    caches: () => [], buildOutputs: () => [], tandemCacheTemps: () => [], sessionScratch: () => [],
    idle: null, simulators: null, sessionImages: null, leakedClones: () => [],
    remove: assert.fail, size: assert.fail, openFresh: () => handles.value,
  };
  d.colima.simulation = { permissions, inventory: { complete: true, instances: [] }, record: (name) => effects.push(name) };
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return { home, root, lima, disks, agents, jobs, job, disk, designate, orphan, permissions, effects, handles, d };
}

test('macOS system jobs cannot erase the retained disk inventory', { skip: process.env.COLIMA_SYSTEM_JOB_TEST !== '1' }, async (t) => {
  assert.equal(process.platform, 'darwin');
  const f = fixture(t), grant = await f.designate('sample');
  f.orphan('sample');
  f.disk('other');
  f.job('unrelated', unrelated);
  fs.writeFileSync(path.join(f.agents, `${SWEEP}.plist`), agentPlist({
    label: SWEEP, program: [process.execPath, path.join(f.home, 'housesitter.mjs'), 'build-sweep', '--if-due', '--quiet'],
    env: { PATH: '/usr/bin:/bin:/usr/sbin', HOME: f.home }, every: 600, log: path.join(f.home, 'housesitter-build-sweep.launchd.log'),
  }));
  const snapshot = () => ['sample', 'other'].map((profile) => {
    const file = path.join(f.disks, `colima-${profile}`, 'datadisk');
    const { dev, ino, birthtimeNs, ctimeNs, blocks } = fs.lstatSync(file, { bigint: true });
    return { dev, ino, birthtimeNs, ctimeNs, blocks, contents: fs.readFileSync(file) };
  });
  const before = snapshot(), bytes = Number(before[0].blocks + before[1].blocks) * 512;
  assert.ok(bytes > 0);
  const real = realDiskDeps({ home: f.home, volume: f.home, env: {} });
  const remove = t.mock.fn(assert.fail);
  const deps = { ...f.d, colima: real.colima, openFresh: realOpenFresh, remove };
  const system = ['/System/Library/LaunchAgents', '/System/Library/LaunchDaemons'];
  const scanned = new Set(), readdir = fs.readdirSync;
  t.mock.method(fs, 'readdirSync', (dir, ...args) => {
    const entries = readdir(dir, ...args);
    if (system.includes(dir) && entries.some((name) => name.endsWith('.plist'))) scanned.add(dir);
    return entries;
  });
  const observations = [];
  for (const mode of ['ordinary', 'preview', 'scheduled', 'Docker argument', 'third profile', 'system only', 'uncertain', 'unrelated']) {
    scanned.clear();
    f.job('reference', mode === 'Docker argument' ? { ...unrelated, ProgramArguments: [process.execPath, '/opt/docker/notes.txt'] } :
      mode === 'third profile' ? { ...unrelated, ProgramArguments: [path.join(f.home, 'colima'), 'start', 'work'] } : unrelated);
    if (mode === 'system only') deps.colima = realDiskDeps({ home: f.home, volume: f.home, env: {}, colimaJobDirs: system }).colima;
    if (mode === 'uncertain') deps.colima = { ...real.colima, simulation: f.d.colima.simulation };
    if (mode === 'unrelated') deps.colima = f.d.colima;
    const row = await buildSweep({ dry_run: mode === 'preview', if_due: mode === 'scheduled' }, deps);
    assert.deepEqual(snapshot(), before);
    assert.deepEqual(row.removed, []);
    assert.equal(row.freed, 0);
    assert.equal(remove.mock.callCount(), 0);
    const complete = mode === 'unrelated';
    assert.deepEqual(f.effects, complete ? ['colima-sample'] : []);
    assert.equal(f.permissions.get('sample'), complete ? undefined : grant);
    t.diagnostic(JSON.stringify({ mode, ...row.colima, expected_bytes: bytes, system_folders: scanned.size,
      unchanged: before.length, freed: row.freed, removal_calls: remove.mock.callCount(), handoffs: f.effects.length }));
    observations.push({ ...row.colima, folders: scanned.size });
  }
  assert.deepEqual(observations, [true, true, true, true, true, true, true, false].map((incomplete) => ({
    retained_disks: 2, allocated_bytes: bytes, incomplete, folders: incomplete ? system.length : 0,
  })));
});

test('a fresh throwaway grant binds the disk before its profile disappears; unrelated installed jobs allow one report-only handoff', async (t) => {
  const f = fixture(t), { dev, ino, birthtimeNs } = await f.designate('sample');
  const file = path.join(f.disks, 'colima-sample', 'datadisk');
  const data = fs.lstatSync(file, { bigint: true });
  assert.deepEqual([dev, ino, birthtimeNs], [data.dev, data.ino, data.birthtimeNs]);
  f.job('unrelated', unrelated);
  await buildSweep({}, f.d);
  assert.deepEqual(f.effects, [], 'a stopped profile remains protected');
  f.orphan('sample');
  await buildSweep({ dry_run: true }, f.d);
  assert.deepEqual(f.effects, [], 'preview never hands off or consumes permission');
  const grant = f.permissions.get('sample');
  f.permissions.set('sample', Object.freeze({ ...grant }));
  await buildSweep({}, f.d);
  assert.deepEqual(f.effects, [], 'a helper-issued grant must be the original object');
  f.permissions.set('sample', grant);
  const row = await buildSweep({}, f.d);
  assert.deepEqual(f.effects, ['colima-sample']);
  assert.equal(row.colima.incomplete, false);
  assert.equal(row.freed, 0);
  assert.deepEqual(row.removed, []);
  assert.ok(fs.existsSync(file));
  assert.equal(f.permissions.has('sample'), false);
  f.permissions.set('sample', grant);
  await buildSweep({}, f.d);
  assert.deepEqual(f.effects, ['colima-sample'], 'even reinserting the same grant cannot reuse it');
  f.permissions.set('sample', Object.freeze({ ...grant }));
  await buildSweep({}, f.d);
  assert.deepEqual(f.effects, ['colima-sample'], 'a copy cannot reuse a grant either');
  f.d.colima.simulation.permissions = new Map([['sample', grant]]);
  await buildSweep({}, f.d);
  assert.deepEqual(f.effects, ['colima-sample'], 'a new permissions Map cannot revive an issued grant');
});

test('job mentions leave unrelated retained counts and bytes visible in ordinary, preview and scheduled sweeps', async (t) => {
  for (const kind of ['unrelated', 'unreadable', 'Docker argument', 'literal Colima-like argument', 'profile argument', 'profile launch']) {
    for (const count of [2, 1, 0]) for (const mode of ['ordinary', 'preview', 'scheduled']) await t.test(`${kind}, ${count} retained, ${mode}`, async (t) => {
      const f = fixture(t), files = [];
      for (let i = 0; i < count; i++) {
        const profile = `leftover-${i}`;
        if (kind !== 'unrelated') {
          await f.designate(profile);
          f.orphan(profile);
          files.push(path.join(f.disks, `colima-${profile}`, 'datadisk'));
        } else files.push(path.join(f.disk(profile), 'datadisk'));
      }
      const held = f.disk('work'), stopped = f.disk('stopped'), attached = f.disk('attached'), open = f.disk('open');
      f.disk('test-vault');
      fs.mkdirSync(path.join(f.lima, 'colima-stopped'));
      fs.writeFileSync(path.join(attached, 'in_use_by'), 'synthetic attachment');
      f.d.openFresh = (file) => path.dirname(file) === open ? [42] : false;
      const job = { ...unrelated, ProgramArguments: [process.execPath] };
      if (kind === 'unreadable') f.job('test', null);
      else if (kind === 'Docker argument') f.job('test', { ...job, ProgramArguments: [process.execPath, '/opt/docker/notes.txt'] });
      else if (kind === 'literal Colima-like argument') f.job('test', { ...job, ProgramArguments: [process.execPath, `${f.root} backup.txt`] });
      else if (kind === 'profile argument') f.job('test', { ...job, ProgramArguments: [process.execPath, 'colima', '--profile=work'] });
      else if (kind === 'profile launch') f.job('test', { ...job, ProgramArguments: [path.join(f.home, 'colima'), 'start', 'work'] });
      else f.job('test', job);
      if (['unrelated', 'unreadable', 'Docker argument', 'literal Colima-like argument'].includes(kind)) fs.mkdirSync(path.join(f.lima, 'colima-work'));
      const all = [...files, ...[held, stopped, attached, open, path.join(f.disks, 'colima-test-vault')].map((dir) => path.join(dir, 'datadisk'))];
      const snapshot = () => all.map((file) => {
        const { dev, ino, birthtimeNs, ctimeNs, mtimeNs, size, blocks } = fs.lstatSync(file, { bigint: true });
        return { dev, ino, birthtimeNs, ctimeNs, mtimeNs, size, blocks, contents: fs.readFileSync(file) };
      });
      const before = snapshot(), bytes = files.reduce((sum, file) => sum + Number(fs.lstatSync(file, { bigint: true }).blocks) * 512, 0);
      if (count && process.platform === 'darwin') assert.ok(bytes > 0);
      const lines = [], rows = [], writes = [], remove = t.mock.fn(assert.fail);
      const grants = [...f.permissions];
      f.d.remove = remove;
      f.d.sweepLog = (row) => rows.push(row);
      f.d.writeSweep = (row) => writes.push(row);
      if (mode === 'scheduled') f.d.readSweep = () => ({ at: f.d.now() });
      const row = await buildSweep({ dry_run: mode === 'preview', if_due: mode === 'scheduled' }, f.d, (line) => lines.push(line));
      const incomplete = kind !== 'unrelated', label = `${kind}, ${count} retained, ${mode}`;
      assert.deepEqual(row.colima, count || incomplete ? {
        retained_disks: count, allocated_bytes: bytes, incomplete,
      } : undefined, label);
      assert.equal(row.freed, 0, label);
      assert.deepEqual(row.removed, [], label);
      assert.equal(remove.mock.callCount(), 0, label);
      assert.deepEqual(f.effects, [], label);
      assert.deepEqual([...f.permissions], grants, label);
      assert.deepEqual(snapshot(), before, label);
      assert.equal(rows.length, mode === 'preview' ? 0 : 1, label);
      assert.equal(writes.filter((w) => w.at === f.d.now()).length, rows.length, label); // those saved on the way keep the last run's time
      if (rows.length) assert.deepEqual(rows[0].colima, row.colima, label);
      if (count) assert.match(lines.join('\n'), new RegExp(`kept ${count} Colima data disk${count === 1 ? '' : 's'}`), label);
      assert.doesNotMatch(JSON.stringify([row, lines]), /leftover-|colima-work|colima-stopped|colima-attached|colima-open|test-vault/, label);
      t.diagnostic(JSON.stringify({ kind, mode, expected_disks: count, expected_bytes: bytes, ...row.colima,
        unchanged: all.length, freed: row.freed, removal_calls: remove.mock.callCount() }));
    });
  }
});

test('profile references protect only the named disk but still refuse every simulated handoff', async (t) => {
  for (const [args, profile = 'work'] of [
    [['colima', 'start', 'work']], [['colima', '--profile', 'work', 'start']],
    [['colima', 'start', '-p', 'work']], [['colima', 'start', '--profile=work']],
    [['colima', 'start', '-pwork']], [['limactl', 'start', 'colima-work']],
    [['colima', 'start', '--cpu', '2', 'work', '--memory', '2']],
    [['sh', '-c', 'colima start --profile="work"']],
    [['colima', 'start', 'status'], 'status'], [['colima', 'start', 'start'], 'start'],
    [['sh', '-c', 'colima start work; echo other']],
    [['colima', '-vpwork', 'start']], [['colima', 'start', '-fpwork']],
    [['sh', '-c', 'echo unrelated\ncolima start work']],
    [['limactl', 'edit', 'colima-work']],
    [['limactl', 'shell', 'colima-work', '--', 'printf', '%s', 'colima-other']],
    [['limactl', 'shell', 'colima-work', '--', 'printf', '%s', 'COLIMA_PROFILE=other']],
    [['limactl', 'shell', 'colima-work', '--', 'printf', '%s', 'LIMA_INSTANCE=colima-other']],
    [['sh', '-c', 'colima start work; printf %s COLIMA_PROFILE=other']],
    [['env', '-u', 'IGNORED', 'COLIMA_PROFILE=work', 'colima', 'start']],
    [['sh', '-c', 'env -u IGNORED COLIMA_PROFILE=work colima start']],
    [['env', '-u', 'IGNORED', 'LIMA_INSTANCE=colima-work', 'limactl', 'start']],
    [['sh', '-c', 'env -u IGNORED LIMA_INSTANCE=colima-work limactl start']],
    [['env', 'OTHER=value', 'COLIMA_PROFILE=work', 'colima', 'start']],
    [['sh', '-c', 'OTHER=value COLIMA_PROFILE=work colima start']],
    [['env', '-vu', 'IGNORED', 'COLIMA_PROFILE=work', 'colima', 'start']],
    [['sh', '-c', 'env -vu IGNORED COLIMA_PROFILE=work colima start']],
  ]) await t.test(args.join(' '), async (t) => {
    const f = fixture(t), grant = await f.designate('sample');
    f.orphan('sample');
    f.disk('other');
    f.disk('2');
    f.disk(profile);
    f.job('launcher', { ...unrelated, ProgramArguments: [args[0] === 'sh' ? '/bin/sh' : path.join(f.home, args[0]), ...args.slice(1)] });
    const files = ['sample', 'other', '2'].map((profile) => path.join(f.disks, `colima-${profile}`, 'datadisk'));
    const bytes = files.reduce((sum, file) => sum + Number(fs.lstatSync(file, { bigint: true }).blocks) * 512, 0);
    for (const opts of [{}, { dry_run: true }, { if_due: true }]) {
      const row = await buildSweep(opts, f.d);
      assert.deepEqual(row.colima, { retained_disks: 3, allocated_bytes: bytes, incomplete: true }, args.join(' '));
      assert.deepEqual(f.effects, []);
      assert.equal(f.permissions.get('sample'), grant);
      assert.equal(row.freed, 0);
      assert.deepEqual(row.removed, []);
    }
  });
});

test('literal shell paths, profile environments and ancestor references stay protected in every mode', async (t) => {
  for (const kind of ['shell path', 'quoted alias', 'redirected path', 'assigned alias', 'escaped alias', 'apostrophe alias', 'profile environment', 'shell profile environment', 'exported profile environment', 'disk ancestor']) await t.test(kind, async (t) => {
    const f = fixture(t), grant = await f.designate('sample');
    f.orphan('sample');
    const held = f.disk('work'), data = path.join(f.disks, 'colima-sample', 'datadisk');
    const alias = path.join(f.home, kind === 'apostrophe alias' ? "held's disk" : 'held disk');
    fs.symlinkSync(held, alias, 'junction');
    const job = { ...unrelated, ProgramArguments: [process.execPath] };
    if (kind === 'shell path') job.ProgramArguments = ['/bin/sh', '-c', `test -f "${path.join(held, 'datadisk')}"`];
    if (kind === 'quoted alias') job.ProgramArguments = ['/bin/sh', '-c', `test -f "${path.join(alias, 'datadisk')}"`];
    if (kind === 'redirected path') job.ProgramArguments = ['/bin/sh', '-c', `cat <"${path.join(held, 'datadisk')}"`];
    if (kind === 'assigned alias') job.ProgramArguments = ['/bin/sh', '-c', `DISK="${path.join(alias, 'datadisk')}"`];
    if (kind === 'escaped alias') job.ProgramArguments = ['/bin/sh', '-c', `test -f ${path.join(alias, 'datadisk').replace(/\\/g, '\\\\').replace(/ /g, '\\ ')}`];
    if (kind === 'apostrophe alias') job.ProgramArguments = ['/bin/sh', '-c', `test -f "${path.join(alias, 'datadisk')}"`];
    if (kind === 'profile environment') job.EnvironmentVariables = { COLIMA_PROFILE: 'work' };
    if (kind === 'shell profile environment') job.ProgramArguments = ['/bin/sh', '-c', 'COLIMA_PROFILE=work colima start'];
    if (kind === 'exported profile environment') job.ProgramArguments = ['/bin/sh', '-c', 'export COLIMA_PROFILE=work; colima start'];
    if (kind === 'disk ancestor') job.WorkingDirectory = f.disks;
    f.job('reference', job);
    for (const opts of [{}, { dry_run: true }, { if_due: true }]) {
      const row = await buildSweep(opts, f.d), count = kind === 'disk ancestor' ? 0 : 1;
      assert.deepEqual(row.colima, { retained_disks: count, allocated_bytes: count * Number(fs.lstatSync(data, { bigint: true }).blocks) * 512, incomplete: true }, kind);
      assert.deepEqual(f.effects, []);
      assert.equal(f.permissions.get('sample'), grant);
      assert.equal(row.freed, 0);
      assert.deepEqual(row.removed, []);
    }
  });
});

test('a literal env assignment retains resolved alias protection without authorizing handoff', async (t) => {
  const f = fixture(t), grant = await f.designate('work');
  f.orphan('work');
  const retained = path.join(f.disk('other'), 'datadisk'), alias = path.join(f.home, 'storage');
  fs.symlinkSync(path.join(f.disks, 'colima-work'), alias, 'junction');
  f.job('reference', { ...unrelated, ProgramArguments: ['/usr/bin/env', `DISK=${path.join(alias, 'datadisk')}`, process.execPath] });
  for (const opts of [{}, { dry_run: true }, { if_due: true }]) {
    const row = await buildSweep(opts, f.d);
    assert.deepEqual(row.colima, { retained_disks: 1, allocated_bytes: Number(fs.lstatSync(retained, { bigint: true }).blocks) * 512, incomplete: false });
    assert.deepEqual(f.effects, []);
    assert.equal(f.permissions.get('work'), grant);
    assert.equal(row.freed, 0);
    assert.deepEqual(row.removed, []);
  }
});

test('default HOME assignments leave retained disks visible while a disk-valued HOME stays protected', async (t) => {
  for (const surface of ['plist', 'argv', 'shell']) for (const protectedHome of [false, true]) await t.test(`${surface}, protected HOME ${protectedHome}`, async (t) => {
    const f = fixture(t), grant = await f.designate('sample');
    f.orphan('sample');
    const held = f.disk('work'), home = protectedHome ? held : f.home;
    const job = { ...unrelated, ProgramArguments: [process.execPath, '/opt/docker/notes.txt'] };
    if (surface === 'plist') job.EnvironmentVariables = { HOME: home };
    if (surface === 'argv') job.ProgramArguments = ['/usr/bin/env', `HOME=${home}`, ...job.ProgramArguments];
    if (surface === 'shell') job.ProgramArguments = ['/bin/sh', '-c', `HOME="${home}" /usr/bin/true /opt/docker/notes.txt`];
    f.job('home', job);
    const files = [path.join(f.disks, 'colima-sample', 'datadisk'), ...protectedHome ? [] : [path.join(held, 'datadisk')]];
    const bytes = files.reduce((sum, file) => sum + Number(fs.lstatSync(file, { bigint: true }).blocks) * 512, 0);
    for (const opts of [{}, { dry_run: true }, { if_due: true }]) {
      const row = await buildSweep(opts, f.d);
      assert.deepEqual(row.colima, { retained_disks: files.length, allocated_bytes: bytes, incomplete: true });
      assert.deepEqual(f.effects, []);
      assert.equal(f.permissions.get('sample'), grant);
      assert.equal(row.freed, 0);
      assert.deepEqual(row.removed, []);
    }
  });
});

test('all profiles named by separate shell commands or a multi-instance Lima command stay protected', async (t) => {
  for (const args of [
    ['/bin/sh', '-c', 'colima start work\ncolima start other'],
    ['/bin/sh', '-c', 'colima start work; colima start other'],
    ['limactl', 'stop', 'colima-work', 'colima-other'],
    ['limactl', 'delete', 'colima-work', 'colima-other'],
  ]) await t.test(args.join(' '), async (t) => {
    const f = fixture(t);
    f.disk('work'); f.disk('other');
    const retained = path.join(f.disk('sample'), 'datadisk');
    f.job('reference', { ...unrelated, ProgramArguments: args });
    for (const opts of [{}, { dry_run: true }, { if_due: true }]) {
      const row = await buildSweep(opts, f.d);
      assert.deepEqual(row.colima, { retained_disks: 1, allocated_bytes: Number(fs.lstatSync(retained, { bigint: true }).blocks) * 512, incomplete: true }, args.join(' '));
      assert.deepEqual(f.effects, []);
      assert.equal(row.freed, 0);
      assert.deepEqual(row.removed, []);
    }
  });
});

test('designation refuses existing names, disks and default profiles without invoking creation', async (t) => {
  const f = fixture(t);
  await f.designate('existing');
  f.orphan('existing');
  fs.mkdirSync(path.join(f.root, 'stopped'));
  fs.mkdirSync(path.join(f.lima, 'colima-Active'));
  for (const profile of ['existing', 'stopped', 'active', 'default', 'vault-test', '../bad']) {
    await assert.rejects(createThrowawayColimaProfile({ root: f.root, profile, create: assert.fail }));
  }
  assert.ok(fs.existsSync(path.join(f.disks, 'colima-existing', 'datadisk')));
  await assert.rejects(createThrowawayColimaProfile({
    root: f.root, profile: 'incomplete', create: () => fs.mkdirSync(path.join(f.lima, 'colima-incomplete')),
  }), /could not bind/);
});

for (const [label, change] of Object.entries({
  relevant: (f) => f.job('reference', { ...unrelated, ProgramArguments: ['/usr/local/bin/colima', 'start', '--profile', 'sample'] }),
  path: (f) => f.job('reference', { ...unrelated, WatchPaths: [path.join(f.disks, 'colima-sample')] }),
  'case-insensitive path': (f) => f.job('reference', { ...unrelated, StandardOutPath: path.join(f.disks, 'COLIMA-SAMPLE', 'datadisk') }),
  dynamic: (f) => f.job('reference', { ...unrelated, ProgramArguments: ['/bin/sh', '-c', '$TEST_COMMAND'] }),
  incomplete: (f) => f.job('reference', { Label: 'test.missing-program' }),
  'missing job directory': (f) => fs.renameSync(f.agents, `${f.agents}.away`),
  unreadable: (f) => f.job('reference', null),
  ambiguous: (f) => f.job('reference', { ...unrelated, EnvironmentVariables: { LIMA_HOME: 1 } }),
  revoked: (f) => f.permissions.delete('sample'),
  unmarked: (f) => f.permissions.clear(),
  active: (f) => fs.writeFileSync(path.join(f.disks, 'colima-sample', 'in_use_by'), 'synthetic attachment'),
  stopped: (f) => fs.mkdirSync(path.join(f.lima, 'colima-sample')),
  replaced: (f) => {
    const file = path.join(f.disks, 'colima-sample', 'datadisk');
    fs.renameSync(file, `${file}.original`);
    fs.writeFileSync(file, 'replacement');
  },
  referenced: (f) => f.d.colima.simulation.inventory.instances.push({ name: 'other', disks: ['colima-sample'] }),
  'incomplete inventory': (f) => { f.d.colima.simulation.inventory.complete = false; },
  open: (f) => { f.handles.value = [42]; },
})) {
  test(`report-only handoff preserves a ${label} disk at either stage`, async (t) => {
    for (const late of [false, true]) {
      const f = fixture(t);
      await f.designate('sample');
      f.orphan('sample');
      f.job('unrelated', unrelated);
      let probes = 0;
      if (late) {
        const protection = f.d.colima.protection;
        f.d.colima.protection = (...args) => { if (++probes === 2) change(f); return protection(...args); };
      } else change(f);
      const row = await buildSweep({}, f.d);
      assert.deepEqual(f.effects, [], late ? 'second stage' : 'first stage');
      assert.equal(row.freed, 0);
      assert.deepEqual(row.removed, []);
      assert.ok(fs.existsSync(path.join(f.disks, 'colima-sample', 'datadisk')));
      if (late) assert.equal(probes, 2, 'the control reached the handoff recheck');
    }
  });
}

test('two missing job snapshots cannot prove that the jobs stayed the same', async (t) => {
  const f = fixture(t), grant = await f.designate('sample');
  f.orphan('sample');
  f.d.colima.protection = () => ({ paths: [], incomplete: false });
  const row = await buildSweep({}, f.d);
  assert.equal(row.colima.incomplete, true);
  assert.deepEqual(f.effects, []);
  assert.equal(f.permissions.get('sample'), grant);
});

test('a changed unrelated job inventory between checks prevents handoff', async (t) => {
  const f = fixture(t);
  await f.designate('sample');
  f.orphan('sample');
  const file = f.job('unrelated', unrelated), protection = f.d.colima.protection;
  let checks = 0;
  f.d.colima.protection = (...args) => {
    if (++checks === 2) f.job('unrelated', { ...unrelated, RunAtLoad: false });
    return protection(...args);
  };
  await buildSweep({}, f.d);
  assert.equal(checks, 2);
  assert.deepEqual(f.effects, []);
});

test('the last inventory scan rechecks earlier jobs after reading later ones', async (t) => {
  const f = fixture(t);
  await f.designate('sample');
  f.orphan('sample');
  f.job('a', unrelated);
  const last = f.job('b', { ...unrelated, Label: 'test.second' });
  const original = f.d.colima.protection;
  let checks = 0;
  const deps = realDiskDeps({
    home: f.home, volume: f.home, env: {}, colimaJobDirs: [f.agents],
    readColimaPlist: (file) => {
      const value = f.jobs.get(file);
      if (checks === 2 && file === last) f.job('a', { ...unrelated, ProgramArguments: ['/usr/local/bin/colima', 'start'] });
      return value;
    },
  });
  f.d.colima.protection = (...args) => { checks++; return checks === 1 ? original(...args) : deps.colima.protection(...args); };
  await buildSweep({}, f.d);
  assert.equal(checks, 2);
  assert.deepEqual(f.effects, []);
});

test('an installed job path alias protects its actual disk target', async (t) => {
  const f = fixture(t);
  await f.designate('sample');
  f.orphan('sample');
  const alias = path.join(f.home, 'storage');
  fs.symlinkSync(path.join(f.disks, 'colima-sample'), alias, 'junction');
  f.job('alias', { ...unrelated, WatchPaths: [alias] });
  await buildSweep({}, f.d);
  assert.deepEqual(f.effects, []);
});

test('a job that cannot be checked does not hide other disks or cancel known protections', async (t) => {
  const f = fixture(t), grant = await f.designate('sample');
  f.orphan('sample');
  const data = path.join(f.disks, 'colima-sample', 'datadisk');
  const alias = path.join(f.home, 'storage');
  fs.symlinkSync(f.disk('held'), alias, 'junction');
  f.job('a', { Label: 'test.unknown', ProgramArguments: [] });
  f.job('z', { ...unrelated, WatchPaths: [alias] });
  for (const dry_run of [false, true]) {
    const row = await buildSweep({ dry_run }, f.d);
    assert.deepEqual(row.colima, { retained_disks: 1, allocated_bytes: fs.statSync(data).blocks * 512, incomplete: true });
    assert.equal(row.freed, 0);
    assert.deepEqual(row.removed, []);
    assert.deepEqual(f.effects, []);
    assert.equal(f.permissions.get('sample'), grant);
  }
});

test('a denied job probe leaves allocations visible but cannot authorize handoff', async (t) => {
  const f = fixture(t), grant = await f.designate('sample');
  f.orphan('sample');
  f.job('denied', unrelated);
  const readColimaPlist = () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); };
  f.d.colima.protection = realDiskDeps({ home: f.home, volume: f.home, env: {}, colimaJobDirs: [f.agents], readColimaPlist }).colima.protection;
  const row = await buildSweep({}, f.d);
  assert.equal(row.colima.retained_disks, 1);
  assert.equal(row.colima.incomplete, true);
  assert.deepEqual(f.effects, []);
  assert.equal(f.permissions.get('sample'), grant);
});

test('the home environment is not a disk reference, but a job watching that same folder is', async (t) => {
  const f = fixture(t);
  f.disk('sample');
  const job = { ...unrelated, EnvironmentVariables: { HOME: f.home } };
  f.job('home', job);
  assert.equal((await buildSweep({}, f.d)).colima.retained_disks, 1);
  f.job('home', { ...job, WatchPaths: [f.home] });
  assert.equal((await buildSweep({}, f.d)).colima, undefined);
});

for (const kind of ['direct', 'linked', 'wrapped', 'PATH']) test(`combined shell options are ambiguous with a ${kind} executable`, async (t) => {
  const f = fixture(t), grant = await f.designate('sample');
  f.orphan('sample');
  fs.symlinkSync(path.join(f.disks, 'colima-sample'), path.join(f.home, 'storage'), 'junction');
  const bin = path.join(f.home, 'bin'), link = path.join(bin, 'runner');
  fs.mkdirSync(bin);
  fs.symlinkSync('/bin/zsh', link);
  const programs = { direct: ['/bin/zsh'], linked: [link], wrapped: ['/usr/bin/nice', '/bin/zsh'], PATH: ['/usr/bin/env', 'runner'] };
  const args = [...programs[kind], '-lc', 'test -f ~/storage/datadisk'];
  f.job('shell', { ...unrelated, EnvironmentVariables: { HOME: f.home, PATH: bin }, ProgramArguments: args });
  const row = await buildSweep({}, f.d);
  assert.equal(row.colima.incomplete, true);
  assert.deepEqual(f.effects, []);
  assert.equal(f.permissions.get('sample'), grant);
});

for (const args of [
  ['/usr/bin/grep', '-c', 'zsh', '/etc/shells'],
  ['/usr/bin/grep', '-e', 'zsh', '-c', '/etc/shells'],
  ['/usr/bin/env', '/usr/bin/grep', '-c', 'root', '/etc/shells'],
]) test(`a search using ${args.join(' ')} is not a shell command`, async (t) => {
  const f = fixture(t);
  await f.designate('sample');
  f.orphan('sample');
  f.job('search', { ...unrelated, ProgramArguments: args });
  const row = await buildSweep({}, f.d);
  assert.equal(row.colima.incomplete, false);
  assert.deepEqual(f.effects, ['colima-sample']);
  assert.equal(row.freed, 0);
  assert.deepEqual(row.removed, []);
});

test('a failed reread cannot forget a protected alias seen earlier in the sweep', async (t) => {
  for (const dry_run of [false, true]) {
    const f = fixture(t);
    f.disk('first');
    f.disk('second');
    const [first, second] = fs.readdirSync(f.disks);
    const alias = path.join(f.home, 'storage');
    fs.symlinkSync(path.join(f.disks, second), alias, 'junction');
    const job = { ...unrelated, WatchPaths: [alias] };
    f.job('watch', job);
    let reads = 0;
    f.d.colima = realDiskDeps({ home: f.home, volume: f.home, env: {}, colimaJobDirs: [f.agents], readColimaPlist: () => ++reads === 1 ? job : null }).colima;
    const row = await buildSweep({ dry_run }, f.d);
    assert.deepEqual(row.colima, { retained_disks: 1, allocated_bytes: fs.statSync(path.join(f.disks, first, 'datadisk')).blocks * 512, incomplete: true });
  }
});

test('both report modes notice an alias retargeted between disks even with an unreadable job', async (t) => {
  for (const dry_run of [false, true]) for (const incomplete of [false, true]) {
    const f = fixture(t);
    delete f.d.colima.simulation;
    const dirs = [f.disk('first'), f.disk('second')], alias = path.join(f.home, 'storage');
    fs.symlinkSync(f.agents, alias, 'junction');
    if (incomplete) f.job('a', null);
    f.job('watch', { ...unrelated, WatchPaths: [alias] });
    const checked = [];
    f.d.openFresh = (file) => {
      checked.push(file);
      if (checked.length === 1) {
        fs.renameSync(alias, `${alias}.original`);
        fs.symlinkSync(dirs.find((dir) => dir !== path.dirname(file)), alias, 'junction');
      }
      return false;
    };
    const row = await buildSweep({ dry_run }, f.d);
    assert.equal(checked.length, 1);
    assert.deepEqual(row.colima, { retained_disks: 1, allocated_bytes: fs.statSync(checked[0]).blocks * 512, incomplete });
    assert.deepEqual(row.removed, []);
  }
});

for (const when of ['job scan', 'handle probe']) test(`an alias retargeted during the final ${when} prevents handoff`, async (t) => {
  const f = fixture(t);
  const grant = await f.designate('sample');
  f.orphan('sample');
  const target = path.join(f.home, 'unrelated'), alias = path.join(f.home, 'storage');
  fs.mkdirSync(target);
  fs.symlinkSync(target, alias, 'junction');
  f.job('alias', { ...unrelated, EnvironmentVariables: { HOME: f.home }, WatchPaths: [alias] });
  const deps = when === 'job scan' ? f.d.colima : f.d;
  const key = when === 'job scan' ? 'protection' : 'openFresh', probe = deps[key];
  let checks = 0;
  deps[key] = (...args) => {
    if (++checks === 2) {
      fs.renameSync(alias, `${alias}.original`);
      fs.symlinkSync(path.join(f.disks, 'colima-sample'), alias, 'junction');
    }
    return probe(...args);
  };
  await buildSweep({}, f.d);
  assert.equal(checks, 2);
  assert.deepEqual(f.effects, []);
  assert.equal(f.permissions.get('sample'), grant);
});

test('ordinary dependencies never load grants or enable Colima handoff', async (t) => {
  const f = fixture(t);
  await f.designate('sample');
  f.orphan('sample');
  delete f.d.colima.simulation;
  const row = await buildSweep({}, f.d);
  assert.deepEqual(f.effects, []);
  assert.equal(row.freed, 0);
  assert.ok(f.permissions.has('sample'));
  assert.ok(fs.existsSync(path.join(f.disks, 'colima-sample', 'datadisk')));
});

test('macOS reads an installed XML and binary plist, not a simulated projection', { skip: process.platform !== 'darwin' }, async (t) => {
  const f = fixture(t), file = path.join(f.agents, 'unrelated.plist');
  fs.writeFileSync(file, '<?xml version="1.0"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict><key>Label</key><string>test.unrelated</string><key>ProgramArguments</key><array><string>/usr/bin/true</string></array><key>RunAtLoad</key><true/></dict></plist>');
  await f.designate('sample');
  f.orphan('sample');
  f.d.colima.protection = realDiskDeps({ home: f.home, volume: f.home, env: {}, colimaJobDirs: [f.agents] }).colima.protection;
  assert.deepEqual(readColimaJob(file, Date.now() + 5000), unrelated);
  const row = await buildSweep({}, f.d);
  assert.deepEqual(f.effects, ['colima-sample']);
  assert.equal(row.freed, 0);
  assert.ok(fs.existsSync(path.join(f.disks, 'colima-sample', 'datadisk')));
  const conversion = spawnSync('/usr/bin/plutil', ['-convert', 'binary1', file]);
  assert.equal(conversion.status, 0);
  assert.deepEqual(readColimaJob(file, Date.now() + 5000), unrelated);
  await f.designate('binary');
  f.orphan('binary');
  const binaryRow = await buildSweep({}, f.d);
  assert.deepEqual(f.effects, ['colima-sample', 'colima-binary']);
  assert.equal(binaryRow.freed, 0);
  assert.ok(fs.existsSync(path.join(f.disks, 'colima-binary', 'datadisk')));
});
