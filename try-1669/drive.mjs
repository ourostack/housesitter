import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const home = os.homedir(), bundles = path.join(home, 'AgentBundles'), label = 'bot.ouro.housesitter.check-in';
const log = path.join(home, 'Library/Logs/housesitter-check-in.launchd.log');
const env = { ...process.env, NODE_EXTRA_CA_CERTS: '/tmp/try/cert.pem' };
const sh = (cmd, ...args) => { const r = spawnSync(cmd, args, { encoding: 'utf8', env, timeout: 180000 }); return { code: r.status, out: `${r.stdout}${r.stderr}`.trim() }; };
const lines = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean) : []);
const clear = () => { for (const f of ['/tmp/try/heard.log', '/tmp/try/asked.log', log]) if (fs.existsSync(f)) fs.truncateSync(f); };
const agent = (ready, running = true) => fs.writeFileSync('/tmp/try/agent.json', JSON.stringify({ daemon_running: running, ready }));
const runs = () => Number(/\bruns = (\d+)/.exec(sh('/bin/launchctl', 'print', `gui/${process.getuid()}/${label}`).out)?.[1] ?? -1);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Waits for launchd to start the job by itself, on its own minute, and says what the Worker and the agent heard from that run. */
async function minute(what) {
  clear();
  const before = runs(), until = Date.now() + 150000;
  while (runs() <= before && Date.now() < until) await sleep(1000);
  await sleep(12000);
  const worker = lines('/tmp/try/heard.log').map(JSON.parse).filter((h) => h.who === 'worker').map(({ body }) => (body ? `agent ${body.agent.slice(0, 8)} ready=${body.ready}${body.gone ? ' gone' : ''}` : 'no word of the agent'));
  console.log(`  ${what}\n    job runs: ${runs() - before}\n    Worker heard: ${worker.join(' | ') || 'nothing'}\n    ouro-v2 was asked: ${lines('/tmp/try/asked.log').join(' | ') || 'nothing'}\n    job's log: ${lines(log).join(' | ') || '(empty)'}`);
}
const config = path.join(home, '.config/housesitter');
const reset = () => {
  sh('housesitter', 'fleet', 'check-in', '--uninstall');
  fs.rmSync(config, { recursive: true, force: true });
  fs.rmSync(bundles, { recursive: true, force: true });
  fs.mkdirSync(bundles, { recursive: true });
};
const install = (name) => {
  clear();
  const r = sh('housesitter', 'fleet', 'check-in', '--install', '--kind', 'personal', '--house', 'on', '--agent', name);
  console.log(`  install --agent ${JSON.stringify(name)}: exit ${r.code}\n    ${r.out.replaceAll('\n', '\n    ')}`);
  return r.code;
};

console.log(`housesitter ${sh('housesitter', '--version').out}, ${fs.realpathSync(sh('which', 'housesitter').out)}`);
const cases = [
  ['1. as reported: config "Ferry", folder ferry', 'Ferry', ['ferry']],
  ['2. the same spelling: ferry, ferry', 'ferry', ['ferry']],
  ['3. all capitals: FERRY, ferry', 'FERRY', ['ferry']],
  ['4. the other way round: ferry, folder Ferry', 'ferry', ['Ferry']],
  ['5. both capitalised: Ferry, Ferry', 'Ferry', ['Ferry']],
  ['6. a space after the name: "Ferry ", ferry', 'Ferry ', ['ferry']],
  ['7. a second agent beside it: Ferry, folders ferry and ferryman', 'Ferry', ['ferry', 'ferryman']],
  ['8. no such agent: Nobody, ferry', 'Nobody', ['ferry']],
];
console.log('\n0. a Mac with no Housesitter config folder yet: ferry, ferry');
reset();
fs.mkdirSync(path.join(bundles, 'ferry.ouro'));
agent(true);
install('ferry');
console.log(`  job loaded: ${runs() >= 0}`);
for (const [title, name, folders] of cases) {
  console.log(`\n${title}`);
  reset();
  for (const f of folders) fs.mkdirSync(path.join(bundles, `${f}.ouro`));
  agent(true);
  fs.mkdirSync(config, { recursive: true });
  fs.writeFileSync(path.join(config, 'config.json'), '{}');
  install(name);
  if (runs() < 0) { console.log('  the job is not loaded, so nothing more to see'); continue; }
  if (title.startsWith('1.')) console.log('  the job runs:', sh('/bin/launchctl', 'print', `gui/${process.getuid()}/${label}`).out.split('\n').filter((l) => /housesitter\.mjs/.test(l)).join('').trim());
  await minute("launchd's own minute, agent ready");
  if (!title.startsWith('1.')) continue;
  agent(false); await minute('agent running, not ready');
  agent(true, false); await minute('agent not running');
  agent(true); await minute('agent ready again');
  fs.renameSync(path.join(bundles, 'ferry.ouro'), path.join(bundles, 'x.ouro')); fs.renameSync(path.join(bundles, 'x.ouro'), path.join(bundles, 'FERRY.ouro'));
  await minute('its folder renamed to FERRY while installed');
}
reset();
