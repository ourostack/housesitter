// Housesitter's command table, declared with Ouro AX's kit. The kit checks every call against it: the words and flags a
// command takes, the --why Housesitter asks of an action other people see, and the one-line refusals. bin/housesitter.mjs runs each
// command through its own switch, reading the flags and words the kit parsed. `effect` says who sees a command:
// "others" when it acts on the Mac or sends a message, "private" when only the person sees it.
import { defineCli, defineCommand, parse } from '../lib/ouro-ui/registry/ouro/ax/ax-command.ts';
import { BASE_EXIT_CODES, defineExitCodes, FINDINGS_EXIT_CODE } from '../lib/ouro-ui/registry/ouro/ax/exit-codes.ts';
import { runCli } from '../lib/ouro-ui/registry/ouro/ax/cli.ts';
import { AxError, errorJson, errorLine } from '../lib/ouro-ui/registry/ouro/ax/problem.ts';

const mac = (description = 'the Mac: its name in the config, its hostname or its tailnet name') => ({ name: 'mac', description });
const word = (name, description, extra = {}) => ({ name, description, ...extra });
const cmd = (def) => defineCommand(def);

// Shared specifications are attached only to commands that use them. Command-specific definitions override these.
const VALUE_FLAGS = {
  address: 'the KVM address', 'stale-min': 'minutes before a heartbeat is stale', 'disk-floor-gb': 'disk floor in GB',
  'always-on': 'comma-separated Macs expected to stay on', from: 'read a saved gist JSON file', id: 'the request ID',
  wait: 'seconds to wait for a result', out: 'where to save the picture', 'max-width': 'maximum picture width in pixels',
  record: 'directory for the recording', minutes: 'duration in minutes', picture: 'read this saved picture',
  home: 'sitter files to use with a saved picture', notify: 'notification target', email: 'email for notifications',
  'silent-min': 'minutes silent before warning', 'watched-by': 'watcher URL', location: 'the Mac’s location',
  fingerprint: 'expected KVM certificate fingerprint', every: 'interval in seconds', re: 'the message being answered',
  as: 'name to use', by: 'who authorized the action', quote: 'the authorization in their words', to: 'message recipient',
  agent: 'agent name', ouro: 'path to the ouro executable', hackamore: 'hackamore configuration as JSON',
  app: 'application to restart', settle: 'settle time in seconds', 'settle-max': 'maximum settle time in seconds',
  grace: 'grace time in seconds', 'person-wait': 'time to wait for the person, in seconds', 'copilot-home': 'Copilot state directory',
  'floor-gib': 'disk floor in GiB', window: 'update window as start-end hours', listing: 'saved update listing',
  'defer-until': 'with --plugin-updates: remind me once at a future ISO time with Z or a UTC offset, unless hooks or security change sooner',
  peer: 'peer to inspect', config: 'configuration file', ref: 'release tag or ref', clone: 'release clone directory',
  'switch-to': 'teach a screen on the way to a second login: second, or agent for the way back',
};
const SWITCH_FLAGS = {
  again: 'allow another test', 'all-frames': 'record desktop frames too', 'allow-downgrade': 'allow an older release',
  'api-open': 'use an open API in the rehearsal', attended: 'confirm someone is watching', 'attended-test': 'run the attended unlock test',
  base64: 'include image data in the result', 'calendar-jobs': 'start and check the jobs login and the calendar should have started', cancel: 'cancel the running restart',
  detach: 'run as a background job', serve: 'serve allowlisted requests', 'disk-prune': 'run the disk maintenance pass',
  double: 'double-click', end: 'end the drill', 'expect-reboot': 'mark an expected reboot', fake: 'use a pretend KVM',
  fast: 'show the replay without delays', filevault: 'teach a FileVault prompt', grid: 'teach the account selection grid',
  heartbeat: 'run the app heartbeat', 'if-due': 'run only when due', hold: 'hold the password unverified',
  local: 'use this Mac only when checking controller access',
  'i-see-the-field': 'confirm the field is visible', install: 'install the recurring job', 'install-agent': 'install the agent',
  'install-keeper': 'install the keeper', 'install-plugin-updates': 'install the plugin update watcher', 'install-recovery': 'install recovery jobs',
  list: 'list details', 'no-sessions': 'omit sessions', now: 'run now', once: 'run one pass', 'open-at-login': 'open the app at login',
  'os-updates': 'run the OS update check', outbox: 'set up the outbox', peek: 'read without marking messages read',
  plain: 'print without color', 'plugin-updates': 'check plugin updates', private: 'hide the screen picture',
  quiet: 'suppress routine output', repair: 'repair what is broken', resume: 'resume sessions', 'resume-only': 'resume without restarting',
  right: 'right-click', sigterm: 'allow SIGTERM if needed', status: 'show status', test: 'mark notifications as tests',
  'this-mac': 'use this Mac’s network details', trial: 'arm one supervised unlock try', uninstall: 'remove the recurring job',
  'uninstall-agent': 'remove the agent', 'uninstall-plugin-updates': 'remove the plugin update watcher',
  'uninstall-recovery': 'remove recovery jobs', watch: 'watch continuously', yes: 'confirm the operation',
  'dry-run': 'preview without changing anything',
};
const FLAGS = Object.fromEntries([
  ...Object.entries(VALUE_FLAGS).map(([name, description]) => [name, { type: 'string', description }]),
  ...Object.entries(SWITCH_FLAGS).map(([name, description]) => [name, { type: 'boolean', description }]),
  ...['also', 'skip'].map((name) => [name, { type: 'string', repeat: true, description: name === 'also' ? 'also resume this session' : 'skip this session' }]),
]);
const COMMAND_FLAGS = {
  demo: 'fast plain',
  adopt: 'address notify email watched-by location fingerprint this-mac outbox fake api-open',
  'controller backup': 'agent',
  secret: 'fake',
  'apple-account': 'status expect-reboot uninstall-agent install-agent dry-run agent ouro hackamore watch now',
  proof: 'record minutes every all-frames',
  plug: 'attended install uninstall quiet agent dry-run',
  doctor: 'private plain',
  status: 'plain private local',
  look: 'picture home plain private',
  screenshot: 'out max-width',
  'screen-clear': 'out',
  click: 'right double',
  computer: 'base64',
  unlock: 'trial hold attended-test',
  'power-cycle': 'attended',
  'power-on': 'attended',
  'want-desktop': 'minutes',
  'update-kvm': 'quiet dry-run',
  strand: 'from dry-run',
  'watch-kvm': 'silent-min test status install uninstall once',
  'alert-test': 'again',
  'learn-prompt': 'i-see-the-field grid filevault switch-to',
  forget: 'yes',
  'peer send': 'as re to now',
  'peer authorize': 'as by quote',
  'peer inbox': 'as peek',
  'peer flush': 'as now',
  'peer watch': 'as agent ouro every once',
  'peer drill': 'as end minutes mac',
  'restart-copilot': 'app also skip resume sigterm dry-run open-at-login settle settle-max grace person-wait copilot-home status cancel install-recovery uninstall-recovery calendar-jobs disk-prune floor-gib now quiet os-updates window listing heartbeat hackamore install-plugin-updates uninstall-plugin-updates plugin-updates defer-until install-keeper resume-only watch detach',
  deploy: 'ref clone allow-downgrade install uninstall quiet',
  'build-sweep': 'install uninstall dry-run now if-due quiet',
  hold: 'quiet dry-run',
  steer: 'install uninstall dry-run repair no-sessions peer quiet list',
  'laptop-arrival': 'config install uninstall dry-run quiet status',
  fleet: 'from stale-min disk-floor-gb always-on',
  'fleet run': 'serve quiet status id wait',
};

// Commands that act on the Mac or send a message: other people see them, so Housesitter needs --why (its own
// rule: the kit takes a reason and asks for none), and a --dry-run that
// does not act is answered with what it would do. adopt, restart-copilot and laptop-arrival keep their own --dry-run.
const OWN_DRY_RUN = new Set(['adopt', 'restart-copilot', 'laptop-arrival', 'hold', 'build-sweep', 'update-kvm', 'close-prompt', 'strand']);

// --why is for an action someone asked for. A dry run or a --status look acts on nothing, and a job the person installed
// on a timer runs as the person set it up, so these run without one. Each list is the flags a command's installed job
// passes (AGENTS in src/recovery.mjs, the crash-resume, Apple Account, laptop-arrival and peer-watch installers).
const SCHEDULED = {
  'restart-copilot': ['heartbeat', 'disk-prune', 'plugin-updates', 'os-updates', 'resume-only', 'calendar-jobs'],
  'apple-account': ['watch'],
  'laptop-arrival': ['quiet'],
  hold: ['quiet'],
  'build-sweep': ['if-due'],
  'peer watch': ['every', 'once'],
  'fleet run': ['serve'],
};
const NOT_SCHEDULED = {
  'apple-account': ['expect-reboot', 'install-agent', 'uninstall-agent'],
  'restart-copilot': ['cancel', 'install-recovery', 'uninstall-recovery', 'install-plugin-updates', 'uninstall-plugin-updates', 'install-keeper'],
  'laptop-arrival': ['install', 'uninstall'],
  'build-sweep': ['install', 'uninstall', 'now'],
};
const WHY = { type: 'string', required: true, placeholder: '"who asked you, and what they said"', description: 'Who asked you, and what they said, like "Riley asked me to post the banner"; it is logged with the action.' };

const COMMANDS = [
  cmd({ name: 'demo', summary: 'the real evening it was built for, replayed (no hardware)', effect: 'private', readOnly: true, args: [word('name', 'night, for one bad night, rehearsed', { required: false })], examples: ['housesitter demo', 'housesitter demo night'] }),
  cmd({ name: 'adopt', summary: 'set up a new KVM next to a Mac: three cables in, then this', effect: 'private', args: [mac()], flags: { heartbeat: { type: 'string', description: 'the heartbeat gist to watch, as its URL' }, 'dry-run': { type: 'boolean', description: 'say what would be set up; change nothing' } }, examples: ['housesitter adopt <mac> --address <ip>'] }),
  cmd({ name: 'set-up', summary: 'take a new Mac from its first setup screen to a desktop; run it again from any screen', effect: 'others', args: [mac()], flags: { 'full-name': { type: 'string', description: 'the new account\'s full name' }, 'short-name': { type: 'string', description: 'the new account\'s name, which is also its home folder' }, region: { type: 'string', description: 'the country or region, as the setup screen writes it (default: this Mac\'s)' } }, examples: ['housesitter set-up <mac> --full-name "Ada Lovelace" --short-name ada'] }),
  cmd({ name: 'controller add', summary: 'make another Mac able to administer a Mac\'s KVM too, over SSH from one that already can', effect: 'private', flags: { 'dry-run': { type: 'boolean', description: 'reach the other Mac and say what would change; send no password, change nothing' }, receive: { type: 'boolean', description: 'not for typing: the other Mac\'s half, which controller add runs there over SSH with its input on stdin' } }, args: [mac(), word('host', 'the other Mac, as `ssh <host>` reaches it')], examples: ['housesitter controller add <mac> <host>', 'housesitter controller add <mac> <host> --dry-run'] }),
  cmd({ name: 'controller backup', summary: 'keep the keys to a Mac\'s KVM in this Mac\'s agent vault, so any Mac that opens it can get in', effect: 'private', flags: { 'dry-run': { type: 'boolean', description: 'say what would be stored; store nothing' } }, args: [mac()], examples: ['housesitter controller backup <mac>', 'housesitter controller backup <mac> --dry-run'] }),
  cmd({ name: 'secret', summary: 'store a secret for a Mac (read from stdin, no echo); --kvm also seals it on the KVM, where the sitter can type it', effect: 'private', flags: { kvm: { type: 'boolean', description: 'also seal it on the KVM over SSH stdin (with nothing on stdin, the Keychain\'s copy), so the sitter can type it at a prompt an agent names (type_secret)' } }, args: [mac(), word('kind', 'mac-password, kvm-admin, outbox-token, ntfy-token, apple-account, or any name of lower-case letters, digits and dashes (like setup-password)')], examples: ['housesitter secret <mac> <mac-password|kvm-admin|outbox-token|ntfy-token|apple-account>', 'housesitter secret <mac> setup-password --kvm'] }),
  cmd({ name: 'apple-account', summary: 'the Apple Account password prompt after an update reboot', effect: 'others', args: [mac()], examples: ['housesitter apple-account <mac> --status'] }),
  cmd({ name: 'proof', summary: 'record what the KVM sees while you restart the Mac', effect: 'private', args: [mac()], examples: ['housesitter proof <mac> --record <dir>'] }),
  cmd({ name: 'plug', summary: 'the smart plug on the Mac\'s cord, or with --kvm on its KVM\'s: find, adopt, read, switch, prove or watch it', effect: 'others', flags: { kvm: { type: 'boolean', description: 'the plug on the KVM\'s own cord, which this Mac switches' } }, args: [mac(), word('action', 'find, adopt, status, on, off, wifi (its network and password on stdin) or prove; with --kvm: find, adopt, status, prove or watch'), word('address', 'which plug to adopt, when several answer: its Bluetooth address, or with --kvm its IP', { required: false })], examples: ['housesitter plug <mac> status', 'housesitter plug <mac> status --kvm'] }),
  cmd({ name: 'doctor', summary: 'everything in one screen: what the KVM sees, the Mac, the budgets; puts back KVM keys this Mac lacks, from the agent vault', effect: 'private', args: [{ ...mac('the Mac; without one, this computer\'s setup'), required: false }], examples: ['housesitter doctor <mac> --private'], flags: { local: { type: 'boolean', description: 'not for typing: this Mac only, as another controller asks it over SSH' } } }),
  cmd({ name: 'status', summary: 'whether the Mac\'s KVM and sitter are reachable, what they see, and whose keys get into the KVM', effect: 'private', readOnly: true, args: [mac()], examples: ['housesitter status <mac>'] }),
  cmd({ name: 'look', summary: 'one read-only look at the screen', effect: 'private', readOnly: true, args: [{ ...mac(), required: false }], examples: ['housesitter look <mac>'] }),
  cmd({ name: 'screenshot', summary: 'the KVM\'s picture of the screen, saved as a JPEG', effect: 'private', readOnly: true, args: [{ ...mac(), required: true }], examples: ['housesitter screenshot <mac> --out shot.jpg'] }),
  cmd({ name: 'screen-clear', summary: 'before reading the screen (an Apple code, say): any sheet, dialog or notification on it, and who acted on it in the last 5 minutes', effect: 'private', readOnly: true, args: [mac()], examples: ['housesitter screen-clear <mac>', 'housesitter screen-clear <mac> --json'] }),
  cmd({ name: 'revive', summary: 'restart the KVM\'s own video when it shows a signal but every grab is blind', effect: 'others', args: [mac()], examples: ['housesitter revive <mac>'] }),
  cmd({ name: 'click', summary: 'click at a point in the last screenshot this session took of the Mac, whatever its size', effect: 'others', args: [mac(), word('x', 'the point\'s x, in that screenshot\'s pixels'), word('y', 'the point\'s y, in that screenshot\'s pixels')], examples: ['housesitter click <mac> <x> <y>'] }),
  cmd({ name: 'type', summary: 'type text on the Mac through the KVM', effect: 'others', args: [mac(), word('text', 'the text to type', { rest: true })], examples: ['housesitter type <mac> <text>'] }),
  cmd({ name: 'key', summary: 'press a key or combo on the Mac through the KVM', effect: 'others', args: [mac(), word('combo', 'a key or combo, such as Return or cmd+space')], examples: ['housesitter key <mac> <combo>'] }),
  cmd({ name: 'scroll', summary: 'scroll on the Mac through the KVM', effect: 'others', args: [mac(), word('direction', 'up or down'), word('amount', 'how many notches', { required: false })], examples: ['housesitter scroll <mac> <up|down> [n]'] }),
  cmd({ name: 'computer', summary: 'run one Anthropic computer-use action, as it is', effect: 'others', args: [mac(), word('computer_action', 'the action, as one JSON object')], examples: ['housesitter computer <mac> \'<json>\''] }),
  cmd({ name: 'unlock', summary: 'ask the sitter to unlock the Mac (it keeps its own limits and checks)', effect: 'others', args: [mac()], examples: ['housesitter unlock <mac>'] }),
  cmd({ name: 'power-cycle', summary: 'ask the sitter to power-cycle the Mac', effect: 'others', args: [mac()], examples: ['housesitter power-cycle <mac> --attended'] }),
  cmd({ name: 'power-on', summary: 'ask the sitter to power the Mac on', effect: 'others', args: [mac()], examples: ['housesitter power-on <mac>'] }),
  cmd({ name: 'want-desktop', summary: 'unlock now, or as soon as it can within some minutes, so an agent can drive the UI', effect: 'others', args: [mac()], examples: ['housesitter want-desktop <mac> --minutes 10'] }),
  cmd({ name: 'strand', summary: 'have Housesitter, your one agent for every Mac, live on this Mac\'s KVM too, on ouro-v2; run again, it finishes or moves him off the old engine', effect: 'private', args: [mac()], examples: ['housesitter strand <mac> --from <mac>', 'housesitter strand <mac> --dry-run'] }),
  cmd({ name: 'update-kvm', summary: 'bring a KVM\'s sitter, page and plugin to this release (every KVM this Mac can, without a name)', effect: 'private', args: [{ ...mac(), required: false }], examples: ['housesitter update-kvm <mac>', 'housesitter update-kvm --dry-run'] }),
  cmd({ name: 'watch-kvm', summary: 'the Mac checks its KVM each minute; each tells you if the other goes silent', effect: 'private', args: [mac()], examples: ['housesitter watch-kvm <mac> --install'] }),
  cmd({ name: 'alert-test', summary: 'one real "I\'m stuck" message through the rules, marked TEST', effect: 'others', args: [mac()], examples: ['housesitter alert-test <mac>'] }),
  cmd({ name: 'learn-prompt', summary: 'teach it the prompt you see on the KVM', effect: 'private', args: [mac(), word('x', 'with --grid: the tile\'s x, as a fraction of the screen; with --switch-to: the user menu\'s', { required: false }), word('y', 'the same for y', { required: false }), word('person-x', 'with --switch-to: the person\'s x in the open menu', { required: false }), word('person-y', 'the same for y', { required: false })], examples: ['housesitter learn-prompt <mac> --i-see-the-field --filevault'] }),
  cmd({ name: 'forget', summary: 'wipe the secrets from the KVM and stop the sitter', effect: 'private', args: [mac()], examples: ['housesitter forget <mac> --yes'] }),
  cmd({ name: 'ls', summary: 'the Mac as state, plus the actions available now (Ouro Reins)', effect: 'private', readOnly: true, args: [mac()], examples: ['housesitter ls <mac>'] }),
  cmd({ name: 'do', summary: 'run one action the Mac offers now', effect: 'others', args: [mac(), word('action', 'an action ls names'), word('input', 'its input, as one JSON object', { required: false })], examples: ['housesitter do <mac> <action> \'<json>\''] }),
  cmd({ name: 'peer send', summary: 'send a message to Housesitter, the agent on the KVM (through a secret gist, at once)', effect: 'others', flags: { op: { type: 'string', description: 'signed peer op: root-key, seal-secret or signin' } }, args: [word('text', 'the message', { rest: true })], examples: ['housesitter peer send <text>'] }),
  cmd({ name: 'peer authorize', summary: 'record your standing authorization for signed peer requests (root key, secret sealing, unattended sign-ins) and put it on the KVM', effect: 'others', flags: { ops: { type: 'string', description: 'comma-separated ops to authorize: root-key, seal-secret, signin (default: all)' } }, args: [word('mac', 'the Mac this is for')], examples: ['housesitter peer authorize <mac> --by <you> --quote "kvm has standing auth"'] }),
  cmd({ name: 'peer inbox', summary: 'read Housesitter\'s new messages, oldest first, each shown once', effect: 'private', examples: ['housesitter peer inbox'] }),
  cmd({ name: 'peer flush', summary: 'send the queued messages if they are due', effect: 'others', args: [{ ...mac('the Mac this link is for; may be left out when the config has one Mac'), required: true }], examples: ['housesitter peer flush <mac> --now'] }),
  cmd({ name: 'peer watch', summary: 'wake the agent when Housesitter writes, and send queued messages when due', effect: 'others', args: [mac('the Mac this link is for')], examples: ['housesitter peer watch <mac> --once'] }),
  cmd({ name: 'peer drill', summary: 'mark planned work on either agent, here and on the KVM: the link labels everything sent meanwhile, and the sitter holds "has not replied" until it ends', effect: 'others', flags: { mac: { type: 'string', description: 'the Mac whose KVM to mark (default: this Mac\'s own). --end ends it there too' } }, args: [word('label', 'what the drill is', { required: false, rest: true })], examples: ['housesitter peer drill "gist outage" --minutes 60'] }),
  cmd({ name: 'restart-copilot', summary: 'restart the GitHub Copilot app without losing any session\'s work', effect: 'others', flags: { mac: { type: 'string', description: 'with --install-recovery: the Mac whose apple-account agent to install too' } }, examples: ['housesitter restart-copilot --dry-run'] }),
  cmd({ name: 'close-prompt', summary: 'close a macOS box on this Mac that has one button and nothing to choose, without a KVM; refused if it has changed since you read it', effect: 'others', args: [word('id', 'the prompt\'s id, from restart-copilot --status --json', { required: true }), word('read', 'the mark that goes with it there, which stands for all it said', { required: true })], examples: ['housesitter close-prompt <id> <read>'] }),
  cmd({ name: 'deploy', summary: 'make a tool\'s release live in one atomic swap (housesitter or shepherd)', effect: 'others', args: [word('name', 'housesitter or shepherd')], examples: ['housesitter deploy housesitter --dry-run', 'housesitter deploy shepherd --ref v0.3.1', 'housesitter deploy housesitter --install'] }),
  cmd({ name: 'build-sweep', summary: 'remove the build output (Rust, Swift, Xcode, package caches) of worktrees idle 2 h; under the disk floor, idle 30 min, and scratch of Claude sessions ended 6 h; --install runs it daily, and every 10 min under the floor', effect: 'others', examples: ['housesitter build-sweep --dry-run', 'housesitter build-sweep --now', 'housesitter build-sweep --install'] }),
  cmd({ name: 'hold', summary: 'keep launchd jobs listed in config off, stopping any that came back', effect: 'others', examples: ['housesitter hold --dry-run'] }),
  cmd({ name: 'push-line', summary: 'whether texts reach this Mac on time: the job that finds a dead line to Apple within a minute or so; needs no KVM and no Tailscale', effect: 'private', flags: {
    install: { type: 'boolean', description: 'put the job on this Mac, or repair it (asks for an administrator\'s password once)' },
    uninstall: { type: 'boolean', description: 'take the job off this Mac' },
  }, examples: ['housesitter push-line', 'housesitter push-line --install'] }),
  cmd({ name: 'steer', summary: 'whether another computer can see and drive this Mac\'s agent sessions', effect: 'private', examples: ['housesitter steer --list'] }),
  cmd({ name: 'laptop-arrival', summary: 'when a Mac that was away is back, bring it up to date and tell the agent once', effect: 'others', args: [mac('the Mac that was away, as its name in the config')], examples: ['housesitter laptop-arrival <mac> --dry-run'] }),
  cmd({ name: 'fleet', summary: 'every Mac side by side, from the fleet gist\'s health records', effect: 'private', readOnly: true, examples: ['housesitter fleet --stale-min 15'] }),
  cmd({ name: 'fleet check-in', summary: 'put this Mac on the fleet page every KVM serves to your phone, or take it off with --uninstall', effect: 'private', flags: {
    kind: { type: 'string', description: 'personal or work' },
    as: { type: 'string', description: 'name shown on the fleet page; without one, --install gives it the name in this Mac\'s settings, or its agent\'s and what kind of Mac it is' },
    agent: { type: 'string', description: 'agent name shown on the fleet page; with --house on, use the same Ouro v2 name on each copy to hear when none can answer for 15 minutes' },
    tell: { type: 'string', description: 'agent on this Mac to tell about prompts waiting five minutes, a KVM going silent or coming back, and, on scheduled checks, disk space falling fast or below the cleaning floor' },
    house: { type: 'string', description: 'on or off (default): also tell housesitter-push, outside the house, that this Mac is there, so your iPhone hears once when the whole house goes quiet and once when it is back; for a personal Mac that never leaves the house' },
    hands: { type: 'string', description: 'on or off (default): let Housesitter, the agent on your KVM, run commands on this Mac as you; it works while this Mac\'s own agent is stuck. Any KVM on your tailnet with the KVM tag can then do so' },
    install: { type: 'boolean', description: 'save the supplied details, check in every minute, keep Spotlight out of agents\' folders (asks for an administrator\'s password once), and add build-sweep, which deletes idle build output, if this Mac never had a disk cleaner' },
    uninstall: { type: 'boolean', description: 'remove the jobs this added and take this Mac off the fleet page' },
    quiet: { type: 'boolean', description: 'suppress routine output' },
    'dry-run': { type: 'boolean', description: 'not supported; refuses without sending or installing' },
  }, examples: ['housesitter fleet check-in', 'housesitter fleet check-in --install --as "Studio" --kind personal --agent Slugger'] }),
  cmd({ name: 'fleet run', summary: 'ask another Mac to run one allowlisted step (through the fleet gist), or read the results', effect: 'others', args: [word('host', 'the Mac that runs it, as its name in the fleet gist', { required: false }), word('step', 'the step\'s name; it must be on that Mac\'s allowlist', { required: false })], examples: ['housesitter fleet run laptop copilot-pins', 'housesitter fleet run --status'] }),
  cmd({ name: 'tailnet-policy', summary: 'a Tailscale policy where the KVM reaches nothing', effect: 'private', readOnly: true, examples: ['housesitter tailnet-policy'] }),
  cmd({ name: 'version', summary: 'print the version', effect: 'private', readOnly: true, examples: ['housesitter version'] }),
].map((c) => ({
  ...c,
  flags: { ...Object.fromEntries((COMMAND_FLAGS[c.name] || '').split(' ').filter(Boolean).map((name) => [name, FLAGS[name]])), ...c.flags },
})).map((c) => (c.effect === 'others'
  ? {
    ...c,
    flags: { ...c.flags, why: c.name === 'do'
      ? { ...WHY, required: false, description: 'Required for actions other people see; read-only actions need no --why.' }
      : { ...WHY, unless: ['dry-run', 'status', ...(SCHEDULED[c.name] ?? [])] } },
    ...(c.examples ? { examples: c.examples.map((e) => (/--(dry-run|status)\b/.test(e) ? e : `${e} --why "the person asked"`)) } : {}),
  }
  : c));

/** Every command word the table declares, in the order the overview lists them. */
export const COMMAND_WORDS = COMMANDS.map((c) => c.name);

/**
 * The CLI as Ouro AX sees it. Its exit codes are the kit's base codes plus the findings code (3), which `doctor` and
 * `fleet` use when a check finds a problem.
 */
export const cli = defineCli({
  name: 'housesitter',
  about: [
    "housesitter: your agents' Mac, looked after while you're away.",
    'Use it to see the Mac, unlock it after a panic, power-cycle a hang, and say what happened.',
  ],
  exits: defineExitCodes([...BASE_EXIT_CODES, FINDINGS_EXIT_CODE]),
  globalFlags: {},
  groups: { peer: 'talk to Housesitter, the agent on the KVM: peer send, peer inbox', controller: 'who can administer a KVM: controller add, controller backup' },
  commands: COMMANDS,
});

// The kit lists groups separately by effect. Hide the private row only in the text overview; command help, JSON
// manifests and parsing still use the full table and retain each command's actual effect.
const overviewCli = {
  ...cli,
  commands: cli.commands.map((c) => c.name === 'peer inbox' ? { ...c, hidden: true } : c),
};

// Earlier releases accepted these flags before the command because they were global.
function commandFirst(argv) {
  let end = 0;
  while (end < argv.length) {
    const token = argv[end];
    if (!token.startsWith('--')) break;
    const name = token.slice(2).split('=')[0];
    let spec = FLAGS[name] || (name === 'json' ? { type: 'boolean' } : null);
    if (!spec) break;
    if (name === 'heartbeat' && /^https?:\/\//.test(argv[end + 1] || '') && argv.slice(end + 2).includes('adopt') && !token.includes('=')) spec = { type: 'string' };
    end += spec.type !== 'boolean' && !token.includes('=') ? 2 : 1;
  }
  if (!end || end >= argv.length) return argv;
  const rest = argv.slice(end);
  const dash = rest.indexOf('--');
  const at = dash < 0 ? rest.length : dash;
  return [...rest.slice(0, at), ...argv.slice(0, end), ...rest.slice(at)];
}

export async function runHelp(argv, io) {
  argv = commandFirst(argv);
  let parsed;
  try {
    parsed = parse(cli, argv);
  } catch (e) {
    if (!(e instanceof AxError)) throw e;
    const suggested = e.shape.code === 'unknown-command'
      ? /^housesitter ([a-z][a-z0-9-]*)(?:\s|$)/.exec(e.shape.fix || '')?.[1]
      : null;
    if (suggested && e.shape.thing.startsWith(suggested) && e.shape.thing.length > suggested.length) {
      const matches = COMMANDS.filter((command) => Object.hasOwn(command.flags, e.shape.thing));
      const shape = {
        ...e.shape,
        fix: matches.length === 1 ? `housesitter ${matches[0].name} --${e.shape.thing}` : 'housesitter --help',
      };
      io.stderr.write(`${errorLine(cli.name, shape)}\n`);
      if (argv.includes('--json')) io.stdout.write(`${JSON.stringify(errorJson(shape), null, 2)}\n`);
      return shape.exit;
    }
    return runCli(cli, argv, io);
  }
  const overview = parsed.kind === 'help' && parsed.topic === undefined && !parsed.json;
  return runCli(overview ? overviewCli : cli, argv, io);
}

/**
 * Whether bin/housesitter.mjs runs argv through its own switch. Help (`help`, `--help`, `-h`, a command's own help) and
 * an unknown command are the kit's, which answers them and exits.
 */
export function isCommand(argv) {
  const word = argv.find((a) => !a.startsWith('-'));
  if (word === 'help' || argv.includes('--help') || argv.includes('-h')) return false;
  const heads = new Set(COMMAND_WORDS.map((w) => w.split(' ')[0]));
  return argv.some((a) => heads.has(a));
}

/**
 * The kit's check of one call: null when it is well formed, else the kit's refusal, printed as the kit prints it (one
 * line on stderr, or the outcome as JSON), with its exit code.
 */
export async function refusalOf(argv, io) {
  argv = commandFirst(argv);
  try {
    parse(cli, argv);
    return null;
  } catch (e) {
    if (!missesWhy(e)) return { exit: await runCli(cli, argv, io) };
    const shape = { ...e.shape, code: 'needs-why' };
    io.stderr.write(`${errorLine(cli.name, shape)}\n`);
    if (argv.includes('--json')) io.stdout.write(`${JSON.stringify(errorJson(shape), null, 2)}\n`);
    return { exit: shape.exit };
  }
}

// To the kit --why is a flag like any other, so it calls a missing one `missing-flag`. The reason is Housesitter's rule,
// and callers know its refusal as `needs-why`.
const missesWhy = (e) => e instanceof AxError && e.shape.code === 'missing-flag' && e.shape.problem.startsWith('needs --why:');

/** The kit's parse of a call that `refusalOf` has passed: its command, its input and whether it asked for `--json`. */
export const parseCall = (argv) => parse(cli, commandFirst(argv));

export function needsWhy(call) {
  const { command, input } = call;
  if (command.effect !== 'others' || command.name === 'do') return false;
  if (typeof input.why === 'string' && input.why.trim()) return false;
  if (input['dry-run'] === true || input.status === true) return false;
  if (command.name === 'restart-copilot' && input['os-updates'] === true && input.now === true) return true;
  if (input.why != null || (NOT_SCHEDULED[command.name] || []).some((name) => input[name] === true)) return true;
  return !(SCHEDULED[command.name] || []).some((name) => typeof input[name] === 'string' ? input[name].trim() : Boolean(input[name]));
}

/**
 * What a `--dry-run` of an acting command would do, without doing it: null when the command is not previewed here
 * (it is not an acting command, or it keeps its own --dry-run), else the one line the person reads.
 */
export function previewOf(argv) {
  const parsed = parse(cli, commandFirst(argv));
  const name = parsed.command.name;
  if (parsed.command.effect !== 'others' || OWN_DRY_RUN.has(name) || parsed.input['dry-run'] !== true) return null;
  return `${name}: dry run; nothing was done. Without --dry-run this acts for the person, and other people see it.`;
}
