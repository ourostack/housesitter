// The command table and the dispatcher must name the same commands, and help, `help --json` and unknown commands come
// from the kit: pure JSON on stdout, exit codes from the table, no voice line.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { COMMAND_WORDS, isCommand } from '../src/cli-table.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(ROOT, 'bin/housesitter.mjs');
const run = (args) => spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8' });

test('the dispatcher handles exactly the commands the table declares', () => {
  const src = fs.readFileSync(BIN, 'utf8');
  const dispatched = new Set([...src.matchAll(/cmd === '([a-z-]+)'/g)].map((m) => m[1]));
  for (const word of ['unlock', 'power-cycle', 'power-on']) dispatched.add(word);
  dispatched.delete('help');
  assert.deepEqual([...dispatched].sort(), [...new Set(COMMAND_WORDS.map((w) => w.split(' ')[0]))].sort());
});

test('help --json is the kit\'s: pure JSON that lists every command with its effect', () => {
  const r = run(['help', '--json']);
  assert.equal(r.status, 0, r.stderr);
  const help = JSON.parse(r.stdout);
  assert.deepEqual(help.commands.map((c) => c.name).sort(), [...COMMAND_WORDS].sort());
  for (const c of help.commands) assert.ok(['private', 'others'].includes(c.effect), c.name);
  assert.equal(help.commands.find((c) => c.name === 'peer inbox').effect, 'private');
  assert.equal(help.commands.find((c) => c.name === 'peer send').effect, 'others');
  assert.deepEqual(help.exitCodes.map((e) => e.name), ['ok', 'error', 'usage', 'findings']);
});

test('the overview lists peer once with the group summary', () => {
  for (const args of [['help'], ['--help']]) {
    const r = run(args);
    assert.equal(r.status, 0, r.stderr);
    const rows = r.stdout.split('\n').filter((line) => /^\s+peer\s/.test(line));
    assert.equal(rows.length, 1);
    assert.match(rows[0], /talk to Housesitter, the agent on the KVM: peer send, peer inbox/);
  }
});

test('version and tailnet-policy return JSON without changing their plain output', () => {
  const version = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
  const policy = fs.readFileSync(path.join(ROOT, 'docs/tailnet-policy.hujson'), 'utf8');
  for (const [command, key, value] of [['version', 'version', version], ['tailnet-policy', 'policy', policy]]) {
    const plain = run([command]);
    const json = run([command, '--json']);
    assert.equal(plain.status, 0, plain.stderr);
    assert.equal(json.status, 0, json.stderr);
    assert.equal(plain.stdout, `${value}\n`);
    assert.deepEqual(JSON.parse(json.stdout), { [key]: value });
  }
});

test('an unknown command exits 2 with one line on stderr and nothing on stdout', () => {
  const r = run(['no-such-command']);
  assert.equal(r.status, 2);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /there is no command "no-such-command"/);
});

test('an unknown command does not suggest a strict-prefix false friend', () => {
  const plain = run(['plugin-updates']);
  assert.equal(plain.status, 2);
  assert.match(plain.stderr, /Fix: housesitter restart-copilot --plugin-updates/);

  const json = run(['plugin-updates', '--json']);
  assert.equal(json.status, 2);
  assert.match(json.stderr, /Fix: housesitter restart-copilot --plugin-updates/);
  assert.equal(JSON.parse(json.stdout).error.fix, 'housesitter restart-copilot --plugin-updates');

  const notAFlag = run(['plugin-update']);
  assert.equal(notAFlag.status, 2);
  assert.match(notAFlag.stderr, /Fix: housesitter --help/);

  const typo = run(['stat']);
  assert.equal(typo.status, 2);
  assert.match(typo.stderr, /Fix: housesitter status/);
});

test('help and a command\'s own help go to the kit; a command word runs the dispatcher', () => {
  assert.equal(isCommand(['help', 'status']), false);
  assert.equal(isCommand(['status', '--help']), false);
  assert.equal(isCommand(['--json', 'help']), false);
  assert.equal(isCommand(['status', 'studio']), true);
  assert.equal(isCommand(['--address', '10.0.0.5', 'adopt']), true);
});

test('command help describes the flags the command uses', () => {
  const adopt = run(['help', 'adopt']);
  const doctor = run(['help', 'doctor']);
  const checkin = run(['help', 'fleet', 'check-in']);
  const screenshot = run(['help', 'screenshot']);
  assert.match(adopt.stdout, /--heartbeat <heartbeat>\s+the heartbeat gist to watch, as its URL/);
  assert.match(doctor.stdout, /--local\s+not for typing: this Mac only/);
  for (const flag of ['--as', '--agent', '--kind', '--install', '--uninstall', '--quiet']) assert.ok(checkin.stdout.includes(flag), flag);
  assert.doesNotMatch(checkin.stdout, /a value the Mac commands read/);
  assert.match(screenshot.stdout, /Definition\n\s+housesitter screenshot <mac>/);
  assert.ok(screenshot.stdout.indexOf('<mac>') < screenshot.stdout.indexOf('--out'));
  const missing = run(['screenshot', '--json']);
  assert.equal(missing.status, 2);
});

test('unsupported previews and conflicting check-in options refuse before effects', () => {
  for (const args of [
    ['steer', '--dry-run', '--uninstall'], ['steer', '--dry-run', '--repair'],
    ['fleet', 'check-in', '--uninstall', '--kind', 'invalid'], ['fleet', 'check-in', '--uninstall', '--kind', ''],
    ['fleet', 'check-in', '--install', '--uninstall'],
    ['laptop-arrival', '--status', '--uninstall'], ['laptop-arrival', '--status', '--install'],
    ['fleet', 'run', '--status', '--serve'],
    ['laptop-arrival', '--dry-run', '--uninstall'],
    ['restart-copilot', '--dry-run', '--uninstall-recovery'],
    ['restart-copilot', '--dry-run', '--uninstall-plugin-updates'],
    ['restart-copilot', '--dry-run', '--cancel'],
  ]) {
    const r = run(args);
    assert.equal(r.status, 2, `${args.join(' ')}: ${r.stderr}`);
    assert.match(r.stderr, /--dry-run cannot preview|--kind is personal or work|choose --install or --uninstall|--status cannot be combined/);
  }
  const installPreview = run(['steer', '--dry-run', '--install']);
  assert.equal(installPreview.status, 0, installPreview.stderr);
  assert.match(installPreview.stdout, /would write/);
});

test('answering a plugin notice cannot request a restart or run another job', () => {
  for (const flags of [['--why', 'test'], ['--plugin-updates', '--detach'], ['--plugin-updates', '--heartbeat']]) {
    const r = run(['restart-copilot', ...flags, '--defer-until', '2030-01-01T12:00Z', '--json']);
    assert.equal(r.status, 2, r.stderr);
    assert.match(JSON.parse(r.stdout).message, /without other restart options/);
  }
  const r = run(['restart-copilot', '--plugin-updates', '--defer-until', 'noon', '--json']);
  assert.equal(r.status, 2, r.stderr);
  assert.match(JSON.parse(r.stdout).message, /future ISO time/);
});

test('--install-recovery installs only the jobs named by their own flag', () => {
  const agents = (...flags) => JSON.parse(run(['restart-copilot', '--install-recovery', ...flags, '--dry-run', '--json']).stdout).agents;
  const jobs = (...flags) => agents(...flags).map((a) => a.label.split('.').at(-1));
  assert.deepEqual(jobs('--calendar-jobs'), ['calendar-jobs']);
  assert.ok(jobs().length > 5);
  assert.match(agents('--disk-prune')[0].text, /<key>ProcessType<\/key><string>Interactive</, 'a busy Mac gives it no time otherwise');
});

test('false exemptions and blank reasons never authorize an acting command', () => {
  for (const args of [
    ['unlock', 'mock', '--dry-run=false'], ['apple-account', 'mock', '--status=false'],
    ['unlock', 'mock', '--why', '   '], ['apple-account', 'mock', '--watch=false'],
    ['do', 'mock', 'left_click', '--why', '   '],
    ['apple-account', 'mock', '--watch', '--expect-reboot'],
    ['restart-copilot', '--heartbeat', '--uninstall-recovery'],
    ['restart-copilot', '--heartbeat', '--why', '   '],
    ['build-sweep', '--if-due', '--uninstall'], ['laptop-arrival', '--quiet', '--uninstall'],
  ]) {
    const r = run([...args, '--json']);
    assert.equal(r.status, 2, `${args.join(' ')}: ${r.stderr} ${r.stdout}`);
    assert.equal(JSON.parse(r.stdout).code, 'needs-why');
  }
});

test('forcing an OS update safe point needs a reason before dispatch', async (t) => {
  const { parseCall, needsWhy } = await import('../src/cli-table.mjs');
  const { AGENTS } = await import('../src/recovery.mjs');
  assert.equal(needsWhy(parseCall(AGENTS.os.args)), false);
  assert.equal(needsWhy(parseCall(['restart-copilot', '--os-updates', '--now=false'])), false);
  assert.equal(needsWhy(parseCall(['restart-copilot', '--os-updates', '--now', '--why', 'a person asked'])), false);
  assert.equal(needsWhy(parseCall(['restart-copilot', '--os-updates', '--now', '--dry-run'])), false);

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-os-preview-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const listing = path.join(home, 'listing.txt'), calls = path.join(home, 'calls.txt');
  fs.writeFileSync(listing, 'No new software available.\n');
  const guard = `data:text/javascript,${encodeURIComponent(`
    import child from 'node:child_process';
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
      child[name] = () => { fs.appendFileSync(process.env.TEST_CALLS, name + '\\n'); throw new Error('system command blocked'); };
    }
    syncBuiltinESMExports();
  `)}`;
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: path.join(home, 'config'), XDG_STATE_HOME: path.join(home, 'state'),
    XDG_CACHE_HOME: path.join(home, 'cache'), NODE_OPTIONS: `--import=${guard}`, TEST_CALLS: calls };
  for (const reason of [[], ['--why', '   ']]) {
    const r = spawnSync(process.execPath, [BIN, 'restart-copilot', '--os-updates', '--now', ...reason, '--json'], { encoding: 'utf8', env });
    assert.equal(r.status, 2, r.stderr || r.stdout);
    assert.equal(JSON.parse(r.stdout).code, 'needs-why');
  }
  const preview = spawnSync(process.execPath, [BIN, 'restart-copilot', '--os-updates', '--now', '--dry-run', '--listing', listing, '--json'], { encoding: 'utf8', env });
  assert.equal(preview.status, 0, preview.stderr || preview.stdout);
  assert.equal(fs.existsSync(calls), false);
  assert.deepEqual(fs.readdirSync(home).sort(), ['listing.txt']);
});

test('command-first heartbeat keeps adopt URL arity without breaking boolean scheduled flags', async () => {
  const { parseCall } = await import('../src/cli-table.mjs');
  const url = 'https://fixture.invalid/heartbeat';
  assert.equal(parseCall(['--heartbeat', url, '--address', '127.0.0.1', 'adopt', 'mock']).input.heartbeat, url);
  assert.equal(parseCall(['--heartbeat', 'restart-copilot']).input.heartbeat, true);
});

test('close-prompt --dry-run looks at the box and says what would happen to it', () => {
  const r = spawnSync(process.execPath, [BIN, 'close-prompt', '1', '0123456789ab', '--dry-run', '--json'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(JSON.parse(r.stdout).would_refuse, /not on the screen|lacks the Accessibility permission/);
});

test('check-in dry-run refuses before doing anything and does not suggest a real install', () => {
  for (const args of [['fleet', 'check-in', '--dry-run'], ['fleet', 'check-in', '--install', '--dry-run']]) {
    const r = run(args);
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /--dry-run is not supported; nothing was sent, installed or removed/);
    assert.doesNotMatch(r.stderr, /Fix:.*--install/);
  }
});


test('check-in leaves a config that another tool generates alone, and says what to add at its source', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-generated-')), config = path.join(dir, 'config.json');
  const text = JSON.stringify({ _generated: 'generated from settings/config.json; edit there', macs: {}, fleet: { name: 'Studio' } });
  fs.writeFileSync(config, text);
  const r = spawnSync(process.execPath, [BIN, 'fleet', 'check-in', '--install', '--tell', 'sam'], { encoding: 'utf8', env: { ...process.env, HOME: dir, HOUSESITTER_CONFIG: config } });
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /nothing was sent or installed.*generated from settings\/config\.json; edit there.*"fleet": \{"name":"Studio","tell":"sam"\} at the source/s);
  assert.equal(fs.readFileSync(config, 'utf8'), text);
  assert.equal(fs.existsSync(path.join(dir, 'Library')), false, 'no job');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a peer link names a Mac the config knows; a returning Mac is the one laptop-arrival.json names; an unknown one is refused with the known names', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-mac-'));
  const config = path.join(dir, 'config.json');
  fs.writeFileSync(config, JSON.stringify({ macs: { studio: {} } }));
  const env = { ...process.env, HOUSESITTER_CONFIG: config };
  const unknown = spawnSync(process.execPath, [BIN, 'peer', 'flush', 'nope', '--why', 'the person asked'], { encoding: 'utf8', env });
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /no Mac called "nope".*studio/);
  // The returning Mac is the file's `peer`, a Mac with no KVM that config.json does not list: no refusal, no name needed.
  const arrival = path.join(dir, 'laptop-arrival.json');
  fs.writeFileSync(arrival, JSON.stringify({ peer: 'laptop', route: ['/bin/true'] }));
  const back = spawnSync(process.execPath, [BIN, 'laptop-arrival', '--config', arrival, '--status', '--json'], { encoding: 'utf8', env: { ...env, HOME: dir } });
  assert.doesNotMatch(back.stderr, /no Mac called/);
  assert.equal(back.status, 0, back.stderr);
  fs.rmSync(dir, { recursive: true, force: true });
});

// 2026-11-16: #98 made every acting command need --why, and every installed launchd job (heartbeat, health watch,
// plugin and OS updates, crash resume, the Apple Account watch, laptop arrival) began failing with "needs --why",
// so freeze and crash recovery stopped. A scheduled job the person installed, a read-only look and a dry run act for
// no one new, so they run without --why; an agent's own restart still needs one.
test('installed jobs, read-only looks and dry runs run without --why; an agent\'s restart still needs one', async () => {
  const { refusalOf } = await import('../src/cli-table.mjs');
  const { AGENTS } = await import('../src/recovery.mjs');
  const refusal = async (argv) => {
    let out = '', err = '';
    const refused = await refusalOf([...argv, '--json'], { stdout: { write: (t) => { out += t; return true; } }, stderr: { write: (t) => { err += t; return true; } } });
    if (!refused) return null;
    assert.equal(refused.exit, 2, argv.join(' '));
    const { code } = JSON.parse(out).error;
    if (code === 'needs-why') assert.match(err, /^housesitter: .*needs --why: .*Fix: housesitter .*--why /);
    return code;
  };
  const needsWhy = async (argv) => await refusal(argv) === 'needs-why';
  const jobs = [
    ...Object.values(AGENTS).map((a) => a.args),
    ['restart-copilot', '--resume-only', '--watch', '--open-at-login'],
    ['restart-copilot', '--plugin-updates', '--quiet'],
    ['apple-account', 'mini', '--watch'],
    ['laptop-arrival', 'laptop', '--config', '/tmp/laptop-arrival.json', '--quiet'],
    ['peer', 'watch', 'mini', '--agent', 'ouroboros', '--every', '60', '--ouro', '/tmp/ouro'],
    ['peer', 'watch', 'mini', '--once'],
  ];
  for (const argv of jobs) assert.equal(await refusal(argv), null, argv.join(' '));
  for (const argv of [['restart-copilot', '--status'], ['restart-copilot', '--dry-run'], ['restart-copilot', '--dry-run', '--list'], ['apple-account', 'mini', '--status'], ['laptop-arrival', 'mini', '--dry-run'], ['deploy', 'shepherd', '--dry-run']]) assert.equal(await needsWhy(argv), false, argv.join(' '));
  for (const argv of [['restart-copilot', '--resume'], ['restart-copilot'], ['apple-account', 'mini', '--now'], ['peer', 'send', 'hi'], ['click', 'mini', '1', '2'], ['deploy', 'housesitter']]) assert.equal(await needsWhy(argv), true, argv.join(' '));
});

// One call per verb, written the way a launchd plist, Shepherd, peer-watch or Ouroboros writes it: the kit must still
// read its words and flags as the verb's code expects (bin/housesitter.mjs reads `opt`, then the words in order).
const WHY = ['--why', 'Riley-asked'];
const VERBS = [
  ['demo night', 'demo', { name: 'night' }],
  ['adopt mini --address 10.0.0.5 --heartbeat https://gist.github.com/x --notify ntfy --dry-run', 'adopt', { mac: 'mini', address: '10.0.0.5', heartbeat: 'https://gist.github.com/x', notify: 'ntfy', 'dry-run': true }],
  ['strand attic --from mini --dry-run', 'strand', { mac: 'attic', from: 'mini', 'dry-run': true }],
  ['update-kvm mini --dry-run', 'update-kvm', { mac: 'mini', 'dry-run': true }],
  [`set-up mini --full-name Ada --short-name ada --region Canada ${WHY.join(' ')}`, 'set-up', { mac: 'mini', 'full-name': 'Ada', 'short-name': 'ada', region: 'Canada' }],
  ['secret mini kvm-admin', 'secret', { mac: 'mini', kind: 'kvm-admin' }],
  ['controller add mini laptop --receive --dry-run', 'controller add', { mac: 'mini', host: 'laptop', receive: true, 'dry-run': true }],
  ['controller backup mini --agent slugger --dry-run', 'controller backup', { mac: 'mini', agent: 'slugger', 'dry-run': true }],
  ['apple-account mini --watch', 'apple-account', { mac: 'mini', watch: true }],
  ['proof mini --record /tmp/proof --minutes 5 --all-frames', 'proof', { mac: 'mini', record: '/tmp/proof', minutes: '5', 'all-frames': true }],
  ['push-line --install --json', 'push-line', { install: true, json: true }],
  [`plug mini adopt 10.0.0.9 ${WHY.join(' ')}`, 'plug', { mac: 'mini', action: 'adopt', address: '10.0.0.9' }],
  ['doctor mini --private --json', 'doctor', { mac: 'mini', private: true }],
  ['status mini', 'status', { mac: 'mini' }],
  ['look mini --plain', 'look', { mac: 'mini', plain: true }],
  ['screenshot mini --out shot.jpg --max-width 800', 'screenshot', { mac: 'mini', out: 'shot.jpg', 'max-width': '800' }],
  ['screen-clear mini --json', 'screen-clear', { mac: 'mini', json: true }],
  [`revive mini ${WHY.join(' ')}`, 'revive', { mac: 'mini' }],
  [`click mini 10 20 --right --double ${WHY.join(' ')}`, 'click', { mac: 'mini', x: '10', y: '20', right: true, double: true }],
  [`type mini hello world ${WHY.join(' ')}`, 'type', { mac: 'mini', text: 'hello world' }],
  [`key mini cmd+space ${WHY.join(' ')}`, 'key', { mac: 'mini', combo: 'cmd+space' }],
  [`scroll mini down 5 ${WHY.join(' ')}`, 'scroll', { mac: 'mini', direction: 'down', amount: '5' }],
  [`computer mini {"action":"screenshot"} ${WHY.join(' ')}`, 'computer', { mac: 'mini', computer_action: '{"action":"screenshot"}' }],
  [`unlock mini ${WHY.join(' ')}`, 'unlock', { mac: 'mini' }],
  [`power-cycle mini --attended ${WHY.join(' ')}`, 'power-cycle', { mac: 'mini', attended: true }],
  [`power-on mini ${WHY.join(' ')}`, 'power-on', { mac: 'mini' }],
  [`want-desktop mini --minutes 10 ${WHY.join(' ')}`, 'want-desktop', { mac: 'mini', minutes: '10' }],
  ['watch-kvm mini --install --silent-min 20', 'watch-kvm', { mac: 'mini', install: true, 'silent-min': '20' }],
  [`alert-test mini ${WHY.join(' ')}`, 'alert-test', { mac: 'mini' }],
  ['learn-prompt mini --i-see-the-field --grid 0.48 0.87', 'learn-prompt', { mac: 'mini', 'i-see-the-field': true, grid: true, x: '0.48', y: '0.87' }],
  ['learn-prompt mini --i-see-the-field --switch-to second 0.9 0.01 0.9 0.08', 'learn-prompt', { mac: 'mini', 'switch-to': 'second', x: '0.9', y: '0.01', 'person-x': '0.9', 'person-y': '0.08' }],
  ['forget mini --yes', 'forget', { mac: 'mini', yes: true }],
  ['ls mini', 'ls', { mac: 'mini' }],
  [`do mini press_key {"key":"a"} ${WHY.join(' ')}`, 'do', { mac: 'mini', action: 'press_key', input: '{"key":"a"}' }],
  [`peer send hello there --op signin ${WHY.join(' ')}`, 'peer send', { text: 'hello there', op: 'signin' }],
  ['peer inbox', 'peer inbox', {}],
  [`peer flush mini --now ${WHY.join(' ')}`, 'peer flush', { mac: 'mini', now: true }],
  ['peer watch mini --agent ouroboros --every 60 --ouro /tmp/ouro', 'peer watch', { mac: 'mini', agent: 'ouroboros', every: '60', ouro: '/tmp/ouro' }],
  [`peer drill gist outage --minutes 60 --mac mini ${WHY.join(' ')}`, 'peer drill', { label: 'gist outage', minutes: '60', mac: 'mini' }],
  [`peer authorize mini --by Owner --ops root-key,seal-secret,signin ${WHY.join(' ')}`, 'peer authorize', { mac: 'mini', by: 'Owner', ops: 'root-key,seal-secret,signin' }],
  ['restart-copilot --resume-only --watch --also Foo --also Bar --skip Baz --heartbeat --mac mini --hackamore {"a":1}', 'restart-copilot', { 'resume-only': true, watch: true, also: ['Foo', 'Bar'], skip: ['Baz'], heartbeat: true, mac: 'mini', hackamore: '{"a":1}' }],
  [`deploy shepherd --ref v0.3.1 --clone /tmp/c ${WHY.join(' ')}`, 'deploy', { name: 'shepherd', ref: 'v0.3.1', clone: '/tmp/c' }],
  ['hold --quiet', 'hold', { quiet: true }],
  ['build-sweep --if-due --quiet', 'build-sweep', { 'if-due': true, quiet: true }],
  ['steer --list', 'steer', { list: true }],
  ['laptop-arrival laptop --config /tmp/l.json --quiet', 'laptop-arrival', { mac: 'laptop', config: '/tmp/l.json', quiet: true }],
  ['fleet --stale-min 15 --disk-floor-gb 20 --always-on mini,studio', 'fleet', { 'stale-min': '15', 'disk-floor-gb': '20', 'always-on': 'mini,studio' }],
  ['fleet check-in --install --as Studio --kind personal --agent Slugger', 'fleet check-in', { install: true, as: 'Studio', kind: 'personal', agent: 'Slugger' }],
  [`fleet run laptop runner --wait 60 ${WHY.join(' ')}`, 'fleet run', { host: 'laptop', step: 'runner', wait: '60' }],
  [`close-prompt 7 0123456789ab ${WHY.join(' ')}`, 'close-prompt', { id: '7', read: '0123456789ab' }],
  ['tailnet-policy', 'tailnet-policy', {}],
  ['version', 'version', {}],
];

test('every verb\'s arguments still parse into the words and flags its code reads', async () => {
  const { parseCall, COMMAND_WORDS } = await import('../src/cli-table.mjs');
  assert.deepEqual([...new Set(VERBS.map((v) => v[1]))].sort(), [...COMMAND_WORDS].sort());
  for (const [line, command, want] of VERBS) {
    const call = parseCall(line.split(' '));
    assert.equal(call.command.name, command, line);
    assert.deepEqual(call.input, { ...call.input, ...want }, line);
  }
});

test('a previously global value flag can precede its command', async () => {
  const { parseCall } = await import('../src/cli-table.mjs');
  const call = parseCall(['--address', 'fixture.invalid', 'adopt', 'fixture', '--heartbeat', 'https://example.invalid']);
  assert.equal(call.input.address, 'fixture.invalid');
  assert.equal(call.input.heartbeat, 'https://example.invalid');
});
