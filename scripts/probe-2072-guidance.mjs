import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';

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
  ];
  const { currentLink } = await import(pathToFileURL(path.join(release, 'src', 'deploy.mjs')));
  const current = currentLink('housesitter', home);
  fs.mkdirSync(path.dirname(current), { recursive: true });
  fs.symlinkSync(release, current);
  for (const [name, args] of jobs) {
    for (const phase of ['new', 'existing']) {
      if (phase === 'existing') {
        const label = name === 'disk-prune' ? 'bot.ouro.housesitter.disk-prune' : name === 'plugin-check' ? 'bot.ouro.housesitter.plugin-updates' : 'bot.ouro.housesitter.deploy-housesitter';
        const agents = path.join(home, 'Library', 'LaunchAgents');
        fs.mkdirSync(agents, { recursive: true });
        fs.writeFileSync(path.join(agents, `${label}.plist`), `<plist><dict><key>Label</key><string>${label}</string><key>ProgramArguments</key><array><string>/fictional/node</string></array></dict></plist>`);
      }
      const run = spawnSync(process.execPath, [path.join(release, 'bin', 'housesitter.mjs'), ...args], { env: { ...process.env, HOUSESITTER_CONFIG: path.join(home, 'fictional-config.json') }, encoding: 'utf8', timeout: 30000 });
      const row = { scenario: `${name}-${phase}-read-only-preview`, exit: run.status, stdout: run.stdout.split(home).join('<fictional-home>'), stderr: run.stderr.split(home).join('<fictional-home>') };
      results.push(row);
    }
  }
}
fs.writeFileSync(path.join(output, 'guidance-observations.json'), JSON.stringify(results, null, 2));
for (const row of results) console.log(JSON.stringify(row));
