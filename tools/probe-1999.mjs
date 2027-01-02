import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import test from 'node:test';

const [mode, packageRoot, evidence] = process.argv.slice(2);
fs.mkdirSync(evidence, { recursive: true });
const write = (name, value) => fs.writeFileSync(path.join(evidence, name), JSON.stringify(value, null, 2));

if (mode === 'message') {
  const released = execFileSync('git', ['-C', packageRoot, 'show', 'b47365d5474c78ba59539ebcacddcef34dd5a3fd:app/HousesitterKit/Tests/HousesitterKitTests/StrandsTests.swift'], { encoding: 'utf8' });
  const prefixEnd = released.indexOf('    @Test func theOtherAnswersWhileTheFirstIsUnplugged');
  const begin = released.indexOf('    /// The phone that sent it was closed');
  const end = released.indexOf('    /// It takes what the phone sends and says nothing', begin);
  if (prefixEnd < 0 || begin < 0 || end < begin) throw new Error('The released message fixture boundaries were not found');
  const common = released.slice(0, prefixEnd).replace('@Suite struct StrandsTests', '@Suite struct Release1999Tests')
    + released.slice(begin, end) + '}\n#endif\n';
  const fixture = path.join(packageRoot, 'app', 'HousesitterKit', 'Tests', 'HousesitterKitTests', 'Release1999Tests.swift');
  fs.writeFileSync(fixture, common);
  const transport = path.join(packageRoot, 'test', 'fixtures', 'strand.py');
  fs.writeFileSync(transport, execFileSync('git', ['-C', packageRoot, 'show', 'b47365d5474c78ba59539ebcacddcef34dd5a3fd:test/fixtures/strand.py']));
  write('common-message-fixture.json', {
    source: 'b47365d5474c78ba59539ebcacddcef34dd5a3fd',
    fixture, transport, sha256: createHash('sha256').update(common).digest('hex'),
    scope: 'Identical supplied tests and fictional Python transport; released product sources unchanged.',
  });
  console.log(`CREATED ${fixture}\nSUPPLIED TRANSPORT ${transport}`);
} else if (mode === 'sweep') {
  const installed = JSON.parse(fs.readFileSync(path.join(packageRoot, 'package.json')));
  const { buildSweep, diskPruneSettings, realDiskDeps } = await import(pathToFileURL(path.join(packageRoot, 'src', 'disk-prune.mjs')));
  const observations = [];
  const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, '-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.invalid', ...args], { stdio: 'pipe' });
  const put = (file, contents = 'synthetic') => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, contents); };
  const hash = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  write('identity.json', {
    version: installed.version, root: packageRoot, home: process.env.HOME,
    node: process.version, platform: process.platform,
    engine_sha256: hash(path.join(packageRoot, 'src', 'idle-agents.mjs')),
    clock: 'Filesystem reads cost 1 simulated millisecond; slow saved-work reads cost 15 simulated seconds. No host load induced.',
  });
  for (const checkoutsFirst of [true, false]) {
    test(`installed ${installed.version}: ${checkoutsFirst ? 'checkouts' : 'empty folders'} first`, async (t) => {
      const home = path.join(process.env.HOME, checkoutsFirst ? 'checkouts-first' : 'empties-first');
      const root = path.join(home, 'temp'), state = path.join(home, 'state'), seed = path.join(home, 'seed');
      fs.mkdirSync(root, { recursive: true });
      fs.mkdirSync(seed, { recursive: true });
      console.log(`CREATED SYNTHETIC HOME ${home}`);
      git(seed, 'init', '-q');
      put(path.join(seed, 'tracked.txt'));
      git(seed, 'add', '.');
      git(seed, 'commit', '-qm', 'Synthetic fixture');
      git(seed, 'remote', 'add', 'origin', 'https://example.invalid/synthetic.git');
      git(seed, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
      const emptyNames = Array.from({ length: 40000 }, (_, i) => `${checkoutsFirst ? 'b' : 'a'}-empty-${String(i).padStart(5, '0')}`);
      const checkoutNames = Array.from({ length: 300 }, (_, i) => `${checkoutsFirst ? 'a' : 'b'}-checkout-${String(i).padStart(3, '0')}`);
      for (const name of emptyNames) fs.mkdirSync(path.join(root, name, 'one', 'two', 'three', 'four', 'five'), { recursive: true });
      for (const [i, name] of checkoutNames.entries()) {
        fs.cpSync(seed, path.join(root, name), { recursive: true });
        put(path.join(root, name, 'only-local.txt'), `Unpushed synthetic work ${i}`);
        put(path.join(root, name, 'out', 'payload.bin'), Buffer.alloc((i < 10 ? 64 : 2) * 1048576));
      }
      const large = ['z-large-12', 'z-large-24', 'z-large-48'];
      for (const name of large) put(path.join(root, name, 'nested', 'inside', 'payload.bin'), Buffer.alloc(Number(name.split('-').at(-1)) * 1048576));
      for (const name of ['y-open', 'y-named', 'y-recent', 'y-vault']) put(path.join(root, name, 'payload.bin'), Buffer.alloc(12 * 1048576));
      put(path.join(root, 'y-vault', 'vault', 'only-copy.txt'));
      const now = Date.now() + 48 * 3600000;
      fs.utimesSync(path.join(root, 'y-recent', 'payload.bin'), new Date(now - 3600000), new Date(now - 3600000));
      const protectedFiles = [...checkoutNames.map((name) => path.join(root, name, 'only-local.txt')),
        ...['y-open', 'y-named', 'y-recent', 'y-vault'].map((name) => path.join(root, name, 'payload.bin'))];
      const before = protectedFiles.map((file) => [file, hash(file)]);
      const real = realDiskDeps({
        home, state, sharedTmp: root, claudeTmp: path.join(home, 'claude'),
        userTmp: null, tempRoots: [root], repoRoots: [], laneRoots: [],
        colimaJobDirs: [], gitPath: '/usr/bin/git',
      });
      const decisions = [], passes = [], lines = [];
      const actualIdle = real.idle();
      let pass = 0;
      t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
      for (const name of ['lstatSync', 'readdirSync']) {
        const read = fs[name];
        t.mock.method(fs, name, (...args) => { t.mock.timers.tick(1); return read(...args); });
      }
      const deps = {
        ...real, now: () => now, usage: () => ({ free: 300 * 1073741824, size: 460 * 1073741824 }),
        buildOutputs: () => [], sessionScratch: () => [], leakedClones: () => [], caches: () => [],
        idle: () => ({
          ...actualIdle, folders: () => [], processes: () => [{ command: `synthetic ${path.join(root, 'y-named')}` }],
          locked: () => false,
          git: (dir, args) => { t.mock.timers.tick(10); return actualIdle.git(dir, args); },
          saved: (dir, skip) => {
            if (checkoutNames.includes(path.basename(dir))) t.mock.timers.tick(15000);
            const verdict = actualIdle.saved(dir, skip);
            decisions.push({ pass, name: path.basename(dir), verdict });
            return verdict;
          },
        }),
        openSnapshot: () => (dir) => dir === path.join(root, 'y-open') || dir === path.join(root, 'y-open.housesitter-removing'),
        remove: (file) => {
          if (!file.startsWith(home + path.sep)) throw new Error(`Removal escaped synthetic home: ${file}`);
          return real.remove(file);
        },
      };
      const emptyCount = () => fs.readdirSync(root).filter((name) => name.includes('-empty-')).length;
      let previous = emptyCount();
      try {
        for (pass = 1; pass <= 2; pass++) {
          const began = Date.now();
          const row = await buildSweep({ t: { ...diskPruneSettings({ idle_agents: true }), buildOutputBudget: 300000, buildSweepStage: 300000 } }, deps, (line) => lines.push(line));
          const remaining = emptyCount();
          passes.push({
            pass, empty_before: previous, empty_after: remaining, elapsed_simulated_ms: Date.now() - began,
            removed: row.removed.map((item) => path.basename(item.dir)),
            large_decisions: decisions.filter((item) => item.pass === pass && large.includes(item.name)),
          });
          previous = remaining;
        }
      } finally {
        t.mock.restoreAll();
        t.mock.timers.reset();
      }
      const result = {
        version: installed.version, ordering: checkoutsFirst ? 'checkouts-first' : 'empties-first',
        passes, large_remaining: large.filter((name) => fs.existsSync(path.join(root, name))),
        successful_large_decisions: [...new Set(decisions.filter((item) => large.includes(item.name) && item.verdict === true).map((item) => item.name))],
        protected_intact: before.every(([file, expected]) => fs.existsSync(file) && hash(file) === expected),
        empty_counts_decline: passes.every((item) => item.empty_after < item.empty_before),
      };
      observations.push(result);
      write('sweep-observations.json', observations);
      fs.writeFileSync(path.join(evidence, `${result.ordering}.log`), lines.join('\n'));
      console.log(`OBSERVED ${JSON.stringify(result)}`);
      if (!result.protected_intact) throw new Error('Synthetic protected work changed');
    });
  }
} else {
  throw new Error('Use message or sweep');
}
