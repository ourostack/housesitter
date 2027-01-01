import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const release = process.env.PROBE_RELEASE, output = process.env.PROBE_EVIDENCE;
const { buildDoctor, renderDoctor } = await import(pathToFileURL(path.join(release, 'src', 'doctor.mjs')));
const now = Date.parse('2027-01-01T00:00:00Z');
const status = { v: 1, at: now, state: 'healthy', since: now, password: 'unverified', secrets: { mac: true }, can: {}, prompt: { taught: 0 }, boot: { init: 'busybox', cron_heal: false }, streamer_forever: false, obs: {}, budgets: { unlock_since_desktop: [0, 2], unlock_hour: [0, 3], unlock_hour_frees_at: now + 600000, cycles_day: [0, 3], blocked: null }, recent: [] };
const results = [];
for (const [scenario, sit] of [['discovered-no-device', { status }], ['unconfigured-no-device', { reading: { state: 'unconfigured', next: 'housesitter doctor studio' }, errors: ['no sitter address'] }]]) {
  const model = buildDoctor({ name: 'studio', mac: { kvm: { endpoints: [] } }, kvm: { error: 'no route' }, sit, access: [{ where: 'this Mac', rootKey: 'no', password: 'no' }], alerts: { install: true }, now });
  const text = renderDoctor(model, { color: false, now });
  fs.writeFileSync(path.join(output, `${scenario}.txt`), text);
  results.push({ scenario, todo: model.todo, text });
}
if (process.platform === 'darwin') {
  const home = process.env.HOME;
  const jobs = [
    ['disk-prune', ['restart-copilot', '--install-recovery', '--disk-prune', '--dry-run', '--json']],
    ['plugin-check', ['restart-copilot', '--install-plugin-updates', '--dry-run', '--json']],
    ['hourly-update', ['deploy', 'housesitter', '--install', '--dry-run', '--json', '--why', 'fictional schedule preview']],
    ['hourly-shepherd-update', ['deploy', 'shepherd', '--install', '--dry-run', '--json', '--why', 'fictional schedule preview']],
  ];
  const { currentLink } = await import(pathToFileURL(path.join(release, 'src', 'deploy.mjs')));
  const shepherd = path.dirname(path.dirname(createRequire(path.join(release, 'package.json')).resolve('@ouro.bot/shepherd')));
  if (JSON.parse(fs.readFileSync(path.join(shepherd, 'package.json'), 'utf8')).name !== '@ouro.bot/shepherd') throw new Error('The installed Shepherd entry did not resolve to its package');
  for (const [target, source] of [['housesitter', release], ['shepherd', shepherd]]) {
    const current = currentLink(target, home);
    fs.mkdirSync(path.dirname(current), { recursive: true });
    fs.symlinkSync(source, current);
  }
  for (const [name, args] of jobs) {
    for (const phase of ['new', 'existing']) {
      if (phase === 'existing') {
        const label = name === 'disk-prune' ? 'bot.ouro.housesitter.disk-prune' : name === 'plugin-check' ? 'bot.ouro.housesitter.plugin-updates' : name === 'hourly-shepherd-update' ? 'bot.ouro.housesitter.deploy-shepherd' : 'bot.ouro.housesitter.deploy-housesitter';
        const agents = path.join(home, 'Library', 'LaunchAgents');
        fs.mkdirSync(agents, { recursive: true });
        fs.writeFileSync(path.join(agents, `${label}.plist`), `<plist><dict><key>Label</key><string>${label}</string><key>ProgramArguments</key><array><string>/fictional/node</string></array></dict></plist>`);
      }
      const started = performance.now();
      const run = spawnSync(process.execPath, [path.join(release, 'bin', 'housesitter.mjs'), ...args], { env: { ...process.env, HOUSESITTER_CONFIG: path.join(home, 'fictional-config.json') }, encoding: 'utf8', timeout: 30000 });
      const row = { scenario: `${name}-${phase}-read-only-preview`, pid: run.pid, deadlineMs: 30000, elapsedMs: Math.round(performance.now() - started), exit: run.status, signal: run.signal, error: run.error?.message ?? null, stdout: typeof run.stdout === 'string' ? run.stdout.split(home).join('<fictional-home>') : run.stdout, stderr: typeof run.stderr === 'string' ? run.stderr.split(home).join('<fictional-home>') : run.stderr };
      results.push(row);
    }
  }
}
fs.writeFileSync(path.join(output, 'guidance-observations.json'), JSON.stringify(results, null, 2));
for (const row of results) console.log(JSON.stringify(row));
