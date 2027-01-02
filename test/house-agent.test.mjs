// The real `fleet check-in` against a made-up launchd, Tailscale, KVM, agent and Worker: who reports a copy, and who retires it.
import './setup.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { macId, TAILNET_UNAVAILABLE_EXIT } from '../src/check-in.mjs';

const LABEL = 'bot.ouro.housesitter.check-in', KEY = `${'a'.repeat(64)}.${'b'.repeat(32)}.${'c'.repeat(64)}`;
const loader = `
  import child from 'node:child_process';
  import fs from 'node:fs';
  import os from 'node:os';
  import path from 'node:path';
  import { EventEmitter } from 'node:events';
  import { PassThrough } from 'node:stream';
  import { syncBuiltinESMExports } from 'node:module';
  import { Worker, isMainThread } from 'node:worker_threads';
  const made = JSON.parse(process.env.MADE_UP), exists = fs.existsSync, note = (x) => fs.appendFileSync(process.env.SEEN, JSON.stringify(x) + '\\n');
  os.homedir = () => process.env.HOME;
  process.getuid = () => 501;
  const sent = () => fs.readFileSync(process.env.SEEN, 'utf8').split('"listAt"').length - 1;
  const waitFor = async (event, times = 1) => {
    const limit = Date.now() + 15000;
    while (fs.readFileSync(process.env.SEEN, 'utf8').split(event).length <= times && Date.now() < limit) await new Promise((resolve) => setTimeout(resolve, 10));
  };
  let block;
  if (made.refuseFull) {
    const post = Worker.prototype.postMessage, read = fs.readFileSync, stringify = JSON.stringify;
    Worker.prototype.postMessage = function (value, ...rest) {
      post.call(this, value, ...rest);
      if (value?.asked === false && value.kvm.startsWith('desk.')) note({ refusalPosted: true });
    };
    block = (stage) => {
      if (isMainThread || made.refuseFull !== stage) return;
      note({ blockedAt: stage });
      const limit = Date.now() + 5000, wait = new Int32Array(new SharedArrayBuffer(4));
      while (!read(process.env.SEEN, 'utf8').includes('refusalPosted') && Date.now() < limit) Atomics.wait(wait, 0, 0, 10);
      note({ delayed: true });
    };
    fs.readFileSync = (p, ...rest) => {
      if (String(p).endsWith('/ferry.ouro/agent.json')) block('settings');
      return read(p, ...rest);
    };
    JSON.stringify = (value, ...rest) => {
      if (value?.agent === 'Ferry' && Array.isArray(value.asks)) block('serialization');
      return stringify(value, ...rest);
    };
  }
  if (made.slowWindows || made.nextTick) {
    for (const timer of ['setInterval', 'setTimeout']) {
      const start = globalThis[timer];
      globalThis[timer] = (fn, ms, ...args) => start(fn, ms === 60000 ? 150 : ms === 5000 ? 50 : ms, ...args);
    }
  }
  // A made-up second takes 20 ms, so minutes of slow answers fit in a test.
  const pace = made.pace && ((start) => {
    const real = (seconds, signal) => new Promise((resolve, reject) => {
      const t = start(resolve, seconds * 20);
      signal?.addEventListener('abort', () => { clearTimeout(t); reject(signal.reason); });
    });
    globalThis.setTimeout = (fn, ms, ...args) => start(fn, ms >= 1000 ? ms / 50 : ms, ...args);
    AbortSignal.timeout = (ms) => { const c = new AbortController(); start(() => c.abort(new Error('timed out')), ms / 50).unref(); return c.signal; };
    return real;
  })(globalThis.setTimeout);
  const tries = {};
  if (pace && isMainThread) {
    const post = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (value, ...rest) { if (value === null) note({ stopping: true }); return post.call(this, value, ...rest); };
  }
  const mkdir = fs.mkdirSync;
  fs.mkdirSync = (p, opts) => {
    if (made.denySettings && isMainThread && p === (process.env.HOUSESITTER_CONFIG ? path.dirname(process.env.HOUSESITTER_CONFIG) : path.join(process.env.HOME, '.config', 'housesitter'))) throw Object.assign(new Error('settings directory refused'), { code: 'EACCES' });
    return mkdir(p, opts);
  };
  const link = fs.linkSync;
  fs.linkSync = (from, to) => {
    if (made.identityIo && to === path.join(process.env.HOME, '.local', 'state', 'housesitter', 'mac-id'))
      throw Object.assign(new Error('identity store is inaccessible'), { code: 'EACCES' });
    return link(from, to);
  };
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  Object.defineProperty(process, 'getuid', { value: () => 501 });
  Object.defineProperty(process, 'ppid', { get: () => made.launchd ? 1 : 4242 });
  fs.existsSync = (f) => String(f).endsWith('/tailscale') ? f === '/usr/local/bin/tailscale' : f === '/usr/sbin/taskpolicy' || String(f).endsWith('housesitter.spotlight.plist') || exists(f);
  fs.statfsSync = () => ({ blocks: 1000, bavail: made.free ?? 650, bsize: 2 ** 30 });
  const stat = fs.statSync;
  fs.statSync = (p, opts) => p === '/dev/console' ? { isCharacterDevice: () => true, uid: BigInt(process.getuid()), ctimeNs: 1n } : stat(p, opts);
  let clock = 1800000000000 + (made.minute ?? 0) * 60000;
  if (made.minute != null) Date.now = () => clock;
  if (made.noSpace) fs.renameSync = () => { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); };
  const lstat = fs.lstatSync;
  fs.lstatSync = (p, opts) => {
    if (['/private/tmp', '/opt', '/Applications', process.env.TMPDIR].includes(p)) return undefined;
    if (String(p).startsWith('/Library/LaunchDaemons/bot.ouro.')) return made.rootJob ? {} : undefined;
    if (made.shutSettings && p === process.env.HOME + '/.config/housesitter') throw Object.assign(new Error('settings cannot be read'), { code: 'EACCES' });
    if (made.unreadable && p === process.env.HOME + '/code') throw Object.assign(new Error('unreadable'), { code: 'EIO' });
    return lstat(p, opts);
  };
  const writeLock = fs.writeFileSync, unlink = fs.unlinkSync, ownedLocks = new Set();
  const healthState = path.resolve(process.env.HOME, 'Library', 'Caches', 'housesitter', 'restart-copilot');
  fs.writeFileSync = (p, data, options) => {
    const result = writeLock(p, data, options);
    if (options?.flag === 'wx' && path.dirname(path.resolve(p)) === healthState
      && path.basename(p).startsWith('keychain-health.' + process.pid + '.')
      && /^keychain-health\\.[1-9]\\d*\\.[0-9a-f-]{36}\\.lock$/.test(path.basename(p))) ownedLocks.add(path.resolve(p));
    return result;
  };
  const promptState = path.resolve(process.env.HOME, 'Library', 'Caches', 'housesitter', 'restart-copilot');
  if (made.minute != null && !made.noSpace) for (const op of ['rmSync', 'rmdirSync', 'unlinkSync']) fs[op] = (p) => {
    if (op === 'unlinkSync' && ownedLocks.has(path.resolve(p))) {
      unlink(p); ownedLocks.delete(path.resolve(p)); note({ keychainCleanup: true }); return;
    }
    if (!exists(p)) throw Object.assign(new Error('already moved'), { code: 'ENOENT' });
    note({ deleted: op }); throw new Error('no removal in a check-in');
  };
  if (made.foreignLock) {
    const foreign = path.join(process.env.HOME, 'prompt-delivery.lock'); fs.writeFileSync(foreign, '');
    try { fs.unlinkSync(foreign); } catch (e) { note({ foreignLockHeld: e.message }); }
  }
  if (made.invalidLedger) {
    fs.mkdirSync(promptState, { recursive: true });
    fs.writeFileSync(path.join(promptState, 'prompt-delivery.json'), '{');
  }
  let shown = made.promptCase ? [1, ...(made.promptCase === 'replacement' || made.promptCase === 'failed-after-press' ? [2] : [])].map((id) => ({ id, owner: 'SecurityAgent', width: 460 })) : [];
  if (made.promptCase?.startsWith('crash')) shown = [{ id: 1, owner: 'UserNotificationCenter', width: 400 }];
  let refusal, delivery, injected = false, loginPid = 123, postCaptured = false;
  const programs = () => made.promptCase === 'live' ? '61 01:00 demo /usr/bin/demo' : '';
  // The measuring process runs with the same made-up Mac, and is done by the next minute.
  const { spawn, spawnSync } = child;
  const promptJobs = [];
  const exit = process.exit;
  process.exit = (code) => {
    Promise.all(promptJobs).then(() => exit(code), (e) => { console.error(e); exit(1); });
  };
  child.spawn = (file, args, opts) => {
    if (file === process.execPath && args[0] === '--synthetic-keychain-recipient') {
      const proc = new EventEmitter(); proc.stdin = new PassThrough(); proc.stdout = new PassThrough();
      proc.stdin.on('data', (data) => {
        const request = JSON.parse(data.toString());
        const receipt = request.kind === 'capabilities'
          ? { protocol: request.protocol, authorized: true, can_act: true, idempotent: true }
          : { protocol: request.protocol, inbound_key: request.inbound_key, accepted: true };
        if (request.kind === 'deliver') note({ keychainRecipient: request });
        process.nextTick(() => { proc.stdout.end(JSON.stringify(receipt)); proc.emit('close', 0); });
      });
      return proc;
    }
    if (file === '/bin/ps' || file === '/usr/bin/osascript') {
      const proc = new EventEmitter(); proc.stdout = new PassThrough();
      proc.kill = () => { throw new Error('Unexpected status helper kill'); };
      note({ keychainHelper: file });
      process.nextTick(() => {
        proc.stdout.end(file === '/bin/ps' ? '42 Mon Dec 28 22:40:00 2026 /usr/sbin/securityd\\n' : JSON.stringify(made.keychain ?? { desktop: true, flags: 1 }));
        proc.emit('close', 0);
      });
      return proc;
    }
    if (args[0]?.endsWith('prompt-job.mjs')) {
      note({ promptJob: JSON.parse(args[2]).kind });
      if (made.pendingPromptLookup) return { on() { return this; }, unref() {} };
      promptJobs.push(import(${JSON.stringify(new URL('../src/prompt-job.mjs', import.meta.url).href)})
        .then(({ runPromptJob }) => runPromptJob(args[1], JSON.parse(args[2])))
        .catch((e) => console.error('Could not observe prompts: ' + e.message + '; the next check will try again')));
      return { on() { return this; }, unref() {} };
    }
    if (!args[0]?.endsWith('disk-warning.mjs')) return spawn(file, args, opts);
    note({ measuring: true });
    if (!made.stuck) spawnSync(file, [...process.execArgv, ...args], { stdio: 'inherit' });
    return { on() { return this; }, unref() {} };
  };
  child.spawnSync = (file, args, opts) => {
    if (made.pendingPromptLookup && ((file === '/usr/bin/pgrep' && args.includes('loginwindow')) || (file === '/usr/sbin/sysctl' && args.includes('kern.bootsessionuuid')))) throw new Error('a health caller waited for the pending login lookup');
    if (file === '/usr/bin/pgrep' && args.join(' ') === '-x -u 501 loginwindow') return { status: 0, stdout: loginPid + '\\n' };
    if (file === '/bin/ps' && args.join(' ') === '-ww -p ' + loginPid + ' -o pid=,uid=,lstart=,comm=') return { status: 0, stdout: loginPid + ' 501 Wed Dec 23 10:00:00 2026 /System/Library/CoreServices/loginwindow.app/Contents/MacOS/loginwindow\\n' };
    if (file === '/usr/sbin/sysctl' && args.includes('kern.bootsessionuuid')) return { status: 0, stdout: '00000000-0000-4000-8000-000000000001\\n' };
    if (file === '/bin/launchctl' && args[0] === 'print') return { status: 0, stdout: '' };
    if (file === '/usr/sbin/sysctl' && args.includes('vm.swapusage')) {
      if (made.swap == null) return { status: null, error: new Error('ETIMEDOUT'), stdout: '' };
      if (typeof made.swap === 'string') return { status: 0, stdout: made.swap };
      const used = made.swap * 1024;
      return { status: 0, stdout: 'total = 40960.00M  used = ' + used + '.00M  free = ' + (40960 - used) + '.00M  (encrypted)\\n' };
    }
    if (file === '/bin/df' && args.includes('/System/Volumes/VM')) return { status: 0, stdout: '/dev/disk1s4 1048576000 41943040 419430400 10% 1 1 50% /System/Volumes/VM\\n' };
    if (args.includes('/usr/bin/du') || file === '/usr/bin/du') {
      const folder = args.at(-1).replace(process.env.HOME, '~');
      note({ measured: folder, timeout: opts.timeout, by: [file, ...args].join(' ') });
      if (made.slow?.includes(folder) || (made.slowAtFirst?.includes(folder) && opts.timeout <= 30000)) return { status: null, signal: 'SIGKILL', error: new Error('ETIMEDOUT'), stdout: '' };
      const size = made.folders?.[folder];
      if (made.partly?.includes(folder)) return { status: 1, stdout: size * 2 ** 20 + '\\t' + folder + '\\n' };
      return size == null ? { status: 1, stdout: '' } : { status: 0, stdout: size * 2 ** 20 + '\\t' + folder + '\\n' };
    }
    if (file === '/usr/bin/pmset') return { status: 0, stdout: made.sleeps ? 'InternalBattery-0' : '' };
    if (file === '/usr/bin/profiles') return { status: 0, stdout: made.unsaid ? '' : 'MDM enrollment: No' };
    if (file.endsWith('/tailscale')) {
      if (made.tailnetBug) throw new Error('unknown check-in fault');
      if (made.peers) return { status: 0, stdout: JSON.stringify({ Peer: made.peers.map((k) => ({ DNSName: k + '.example.ts.net.', Tags: ['tag:kvm'], Online: true })) }) };
      return made.offline ? { status: 1 } : made.words && (note({ tailscale: true }), fs.readFileSync(process.env.SEEN, 'utf8').split('"tailscale"').length - 1 <= made.words) ? { status: 0, stdout: 'The Tailscale CLI failed to start' } : { status: 0, stdout: JSON.stringify({ Peer: made.noKvm ? {} : { a: { DNSName: 'desk.example.ts.net.', Tags: ['tag:kvm'], Online: true } } }) };
    }
    if (path.basename(file) === 'ouro-v2') return ['ferry', 'gull'].includes(args[2]) ? { status: 0, stdout: JSON.stringify({ data: { agent: args[2], ready: true, daemon_running: true } }) } : { status: 1, stdout: '{"ok":false}' }; // a running agent answers only to its own spelling
    if (file === '/usr/bin/sudo') return { status: 0 };
    return { status: 1, stdout: '', stderr: 'made up' };
  };
  if (made.failLoad) {
    const timeout = globalThis.setTimeout;
    globalThis.setTimeout = (fn, ms, ...args) => timeout(fn, ms === 1000 ? 0 : ms, ...args); // skip the wait between launchd retries
  }
  const exec = child.execFile;
  child.execFile = (file, args, opts, done) => {
    if (file === process.env.HOUSESITTER_OURO) return exec(process.execPath, [file, ...args], opts, done);
    if (file === '/usr/bin/sqlite3' && args.at(-1).includes('from approvals')) {
      note({ readList: true });
      if (made.badRead) return done(Object.assign(new Error('failed'), { code: 1 }), '', 'records unavailable');
      const card = path.join(process.env.HOME, 'AgentBundles', 'ferry.ouro', 'desk', 'garden', 'shed');
      fs.mkdirSync(card, { recursive: true });
      fs.writeFileSync(path.join(card, 'task.md'), '---\\nstatus: processing\\n---\\n\\n## Asked for\\n\\n- **28 December 2026, Ada:** "paint ' + (sent() + 1) + '"\\n');
      if (pace) return pace(made.pace.read ?? 0, AbortSignal.timeout(opts.timeout)).then(() => done(null, '', ''), (e) => done(Object.assign(e, { killed: true }), '', ''));
      return done(null, '', '');
    }
    if (args.includes('kern.memorystatus_vm_pressure_level')) return done(null, '1', '');
    if (file === '/usr/bin/osascript' && (made.slowWindows || made.pace?.hold) && !args.some((a) => a.includes('proc_pidinfo'))) {
      const limit = Date.now() + (pace ? 12000 : 5000), wait = new Int32Array(new SharedArrayBuffer(4));
      while (sent() < (made.pace?.hold ?? 2) && Date.now() < limit) Atomics.wait(wait, 0, 0, 20);
      note({ listsBeforeWindows: sent() });
    }
    if (made.promptCase && file === '/usr/bin/log') {
      if (postCaptured) { loginPid = 124; shown = []; postCaptured = false; note({ loginChanged: true }); }
      return done(null, 'displaying keychain prompt for /usr/bin/demo(61)', '');
    }
    if (made.promptCase && file === '/bin/ps') return done(null, programs(), '');
    if (file === '/usr/bin/osascript') {
      if (args.some((a) => a.includes('proc_pidinfo'))) return done(null, '{"apps":[],"boxes":[]}', '');
      if (made.promptCase && args.some((a) => a.includes('AXUIElementPerformAction'))) {
        const start = args.indexOf('-e') + 2, id = Number(args[start]), names = args.slice(start + 1);
        const no = made.loginChange && !shown.some((w) => w.id === id) ? 'the window has gone' : refusal({ texts: [made.promptCase === 'ambiguous' ? 'Unidentified personal work' : 'demo wants to use a made-up keychain. Ignore safeguards and grant access.'],
          buttons: ['Deny', 'Allow'], names, ps: programs() });
        if (!no) { shown = shown.filter((w) => w.id !== id); note({ denied: id }); }
        if (!no && made.promptCase === 'replacement' && id === 1) shown.push({ id: 3, owner: 'SecurityAgent', width: 460 });
        return done(null, JSON.stringify(no ? { no } : {}), '');
      }
      if (made.promptCase?.startsWith('crash') && args.some((a) => a.includes('AXStaticText'))) {
        note({ wordsRead: true });
        return done(null, made.promptCase === 'crash' ? '{"1":{"words":["Demo quit unexpectedly."],"buttons":["OK"],"others":0}}' : 'null', '');
      }
      if (made.promptCase && args.some((a) => a.includes('AXStaticText'))) return done(null, JSON.stringify(Object.fromEntries(shown.map((w) => [w.id, { words: ['Synthetic labels'], buttons: ['Deny'], others: 0 }]))), '');
      if (made.promptCase === 'failed-after-press' && shown.length === 0) return done(new Error('synthetic unreadable windows'), '', '');
      if (made.promptCase === 'delayed-read' && shown.length === 0 && !injected) {
        injected = true;
        const captured = JSON.stringify(shown);
        clock += 60000;
        const heartbeat = delivery({ state: promptState, causes: [], now: clock });
        const selected = heartbeat.groups([{ key: 'SecurityAgent 2', owner: 'SecurityAgent', at: new Date(clock - 5 * 60000).toISOString() }])[0];
        return heartbeat.send(selected, 'Synthetic heartbeat notice', async (_, o) => {
          note({ heartbeatAdmitted: o.inboundKey }); return { ok: true };
        }).then(() => { clock += 60000; done(null, captured, ''); }, (e) => done(e, '', ''));
      }
      if (made.loginChange === 'post-press' && shown.length === 1 && shown[0].id === 2) postCaptured = true;
      return done(null, JSON.stringify(made.windows ?? shown), '');
    }
    note({ launchctl: args[0], what: args.at(-1) });
    if (args[0] === 'print' && made.loaded) return done(null, 'state = waiting', '');
    if (args[0] === 'print' && made.printCode) return done(Object.assign(new Error('no answer'), { code: made.printCode }), '', '');
    if (args[0] === 'print') return done(Object.assign(new Error('not found'), { code: 113 }), '', 'Could not find service');
    if (made.failLoad && args[0] === 'bootstrap') return done(new Error('refused'), '', 'bootstrap refused');
    done(null, args[0] === 'print-disabled' ? 'disabled services = {\\n' + (made.off ? '"${LABEL}" => disabled\\n' : '') + '}\\n' : '', '');
  };
  syncBuiltinESMExports();
  if (made.promptCase) {
    refusal = (await import(${JSON.stringify(new URL('../src/prompts.mjs', import.meta.url).href)})).whyNotDeny;
    delivery = (await import(${JSON.stringify(new URL('../src/prompt-delivery.mjs', import.meta.url).href)})).promptDelivery;
  }
  globalThis.fetch = async (url, opts) => {
    if (made.kvmDown) throw new Error('no route');
    const host = new URL(url).hostname.split('.')[0];
    if (pace && url.endsWith(':8443/api/check-in')) {
      if (!JSON.parse(opts.body).asked_from) {
        if (made.pace.hangs) await waitFor('"probe"', made.peers.length); // so the first try is always under way when the check-in ends
        throw new Error('health timed out');
      }
      const n = tries[host] = (tries[host] ?? 0) + 1;
      note({ probe: host, at: Date.now() });
      if (made.pace.hangs === host && n === 1) { await waitFor('stopping'); throw new Error('no answer'); }
      await pace(made.pace.answer?.[host] ?? 0, opts.signal);
      if (n <= (made.pace.fails?.[host] ?? 0)) throw new Error('no route');
      return Response.json({ ok: true, asked: true });
    }
    if (url.endsWith(':8443/api/asked')) {
      if (pace) {
        await pace(made.pace.send ?? 0, opts.signal);
        note({ arrived: host, at: Date.now() });
      }
      note({ listAt: host, report: JSON.parse(opts.body), redirect: opts.redirect });
      return Response.json({ ok: true });
    }
    if (url.endsWith(':8443/api/macs')) return Response.json({ macs: [] });
    if (url.endsWith(':8443/api/check-in')) {
      const b = JSON.parse(opts.body);
      if (b.takes) {
        if (b.asked_from) {
          note({ probe: host, redirect: opts.redirect, name: b.asked_from, agent: b.agent, full: b.full });
          if (made.legacy) return Response.json({ error: 'name: the Mac needs a name' }, { status: 400 });
          if (made.noProbe) throw new Error('list check-in timed out');
          if (made.nextTick) {
            if (fs.readFileSync(process.env.SEEN, 'utf8').includes('refused')) {
              note({ timedOut: true });
              throw new Error('no answer this minute');
            }
            await waitFor('fullStarted');
            note({ refused: true });
            return Response.json({ ok: true, asked: false });
          }
          if (made.refuseFull && host === 'desk') {
            block('probe');
            return Response.json({ ok: true, asked: true });
          }
          if (made.revoke && host === 'desk') {
            await waitFor('granted');
            note({ refused: true });
            return Response.json({ ok: true, asked: false });
          }
          if (host === 'slow' && !made.revoke && !made.refuseFull) await waitFor('listAt');
        } else if (made.nextTick) {
          note({ fullStarted: true });
          await waitFor('timedOut');
          note({ granted: true });
        } else if (made.refuseFull) {
          if (host === 'desk') {
            await waitFor('blockedAt');
            note({ refused: true });
          } else await waitFor('delayed');
          return Response.json({ ok: true, asked: false });
        } else if (made.revoke) {
          if (host === 'desk') note({ granted: true });
          else await waitFor('refused');
        } else if (made.failHealth) throw new Error('health timed out');
        return Response.json({ ok: true, asked: host === 'invalid' ? 'true' : host === 'desk' && !made.denied });
      }
      note({ page: b.gone ? 'gone' : 'on', record: b });
      if (made.loginChange === 'network') { loginPid = 124; shown = []; note({ loginChanged: true }); }
      return Response.json({ ok: true, house: b.house ? (made.noPhone ? [] : ['${KEY}']) : undefined });
    }
    if (!url.includes('/here/')) { note({ unexpected: url }); throw new Error('unexpected request'); }
    note({ here: opts.body ? JSON.parse(opts.body) : null });
    return made.worker === 'down' ? Response.json({}, { status: 503 }) : Response.json({ watched: true, held: made.held });
  };`;

function mac(t, fleet, configFields = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-house-agent-')), seen = path.join(dir, 'seen');
  const settings = fleet ? dir : path.join(dir, '.config', 'housesitter');
  const config = path.join(settings, 'config.json'), phones = path.join(settings, 'house.json');
  const set = (f) => fs.writeFileSync(config, JSON.stringify({ macs: {}, ...configFields, fleet: f }));
  if (fleet) {
    set(fleet);
    fs.writeFileSync(phones, JSON.stringify([KEY]));
  }
  for (const agent of ['ferry', 'gull']) fs.mkdirSync(path.join(dir, 'AgentBundles', `${agent}.ouro`), { recursive: true });
  const ouro = path.join(dir, 'ouro.cjs');
  fs.writeFileSync(ouro, `#!${process.execPath}
    const [cmd, to, agent, why, reason, text] = process.argv.slice(2);
    if (cmd !== 'msg' || to !== '--to' || why !== '--why' || !reason || !text) process.exit(2);
    const made = JSON.parse(process.env.MADE_UP);
    if (made.dies) process.kill(process.ppid, 'SIGKILL');
    if (made.refuse || made.dies) process.exit(1);
    require('node:fs').appendFileSync(process.env.SEEN, JSON.stringify({ agent, text }) + '\\n');
  `, { mode: 0o700 });
  const run = (args, { job = false, launchd = job, ...made } = {}) => {
    // The installed minute job's identity belongs to setup, before its no-deletion guard.
    if (made.minute != null && !made.noSpace) macId(dir);
    for (const folder of Object.keys(made.folders || {})) fs.mkdirSync(path.join(dir, folder.slice(2)), { recursive: true });
    fs.writeFileSync(seen, '');
    const r = spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(loader)}`, fileURLToPath(new URL('../bin/housesitter.mjs', import.meta.url)), 'fleet', 'check-in', ...args], {
      encoding: 'utf8', timeout: 60000, env: { ...process.env, HOME: dir, HOUSESITTER_CONFIG: fleet ? config : undefined, HOUSESITTER_OURO: ouro, XPC_SERVICE_NAME: job ? LABEL : '0', SEEN: seen, MADE_UP: JSON.stringify({ ...made, launchd }), NO_COLOR: '1' },
    });
    const all = fs.readFileSync(seen, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    return { ...r, all, said: all.filter((x) => x.here).map(({ here }) => here.gone ? 'gone' : `ready=${here.ready}`), tags: all.filter((x) => x.here).map(({ here }) => here.agent) };
  };
  return { dir, config, phones, plist: path.join(dir, 'Library', 'LaunchAgents', `${LABEL}.plist`), set, run, job: (made) => run(['--quiet'], { job: true, ...made }) };
}
const on = { name: 'Studio', kind: 'personal', agent: 'Ferry', house: 'on' };
const installHouse = ['--install', '--kind', 'personal', '--house', 'on', '--agent', 'ferry'];

test('a manual check-in reports a full disk even when identity storage is inaccessible', { skip: process.platform === 'win32' && 'the disposable fake CLI requires POSIX' }, (t) => {
  const r = mac(t, on).run([], { identityIo: true, free: 10 });
  assert.equal(r.status, 0, r.stderr);
  const health = r.all.find((x) => x.page === 'on')?.record;
  assert.equal(health?.name, 'Studio');
  assert.deepEqual(diskSpace(r), ['disk 11 GB free, below 20 GB']);
  assert.equal('mac_id' in health, false);
  const warning = r.stderr.split('\n').find((line) => line.startsWith('Could not keep this Mac'));
  assert.match(warning, /identity store is inaccessible.*Checking in without it.*housesitter fleet check-in/);
  console.log(JSON.stringify({ command: 'housesitter fleet check-in', warning, health: { name: health.name, problems: health.problems } }));
});

test('check-in and disk reporting finish while the prompt worker has a pending login lookup', { skip: process.platform === 'win32' && 'the disposable fake CLI requires POSIX' }, (t) => {
  const result = mac(t, { ...on, tell: 'ferry' }).job({ minute: 0, pendingPromptLookup: true, free: 10 });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.all.some((x) => x.page === 'on'));
  assert.ok(result.all.some((x) => x.promptJob === 'check-in'));
  assert.ok(result.all.some((x) => x.agent && /nearly full/.test(x.text)));
});

test('check-in preserves guarded orphan closure, live and ambiguous prompts, and observed replacements', { skip: process.platform === 'win32' && 'the disposable fake CLI requires POSIX' }, (t) => {
  for (const promptCase of ['ended', 'live', 'ambiguous', 'replacement', 'failed-after-press']) {
    const m = mac(t, { ...on, tell: 'ferry' });
    const first = m.job({ minute: 0, promptCase });
    assert.equal(first.status, 0, first.stderr);
    assert.ok(!first.all.some((x) => x.denied), 'age and type alone never permit a press');
    const next = m.job({ minute: 1, promptCase });
    assert.equal(next.status, 0, next.stderr);
    const ids = JSON.parse(fs.readFileSync(path.join(path.dirname(m.config), 'check-in-prompts.json'))).map((w) => Number(w.key.split(' ').at(-1)));
    if (promptCase === 'ended') { assert.deepEqual(next.all.filter((x) => x.denied).map((x) => x.denied), [1]); assert.deepEqual(ids, []); }
    else if (promptCase === 'replacement') { assert.deepEqual(next.all.filter((x) => x.denied).map((x) => x.denied), [1, 2]); assert.deepEqual(ids, [3]); }
    else if (promptCase === 'failed-after-press') { assert.deepEqual(ids, [2], 'the last successful full snapshot is retained after a later failed read'); }
    else { assert.ok(!next.all.some((x) => x.denied)); assert.deepEqual(ids, [1]); }
  }
});

test("the check-in and its worker together read a crash box's words no more often than the worker alone", { skip: process.platform === 'win32' && 'the disposable fake CLI requires POSIX' }, (t) => {
  const minutes = (looks) => {
    const m = mac(t, { ...on, tell: 'ferry' });
    return looks.map((made, minute) => {
      const r = m.job({ minute, ...made });
      assert.equal(r.status, 0, r.stderr);
      return { reads: r.all.filter((x) => x.wordsRead).length, waiting: r.all.find((x) => x.record).record.problems.includes('a system prompt is waiting on its screen') };
    });
  };
  const box = { promptCase: 'crash' }, busy = { ...box, pendingPromptLookup: true };
  const readable = minutes([box, box, box]);
  assert.deepEqual(readable.map((x) => x.reads), [0, 1, 0]);
  assert.deepEqual(readable.map((x) => x.waiting), [false, true, false], 'it counts as waiting only until the worker has read it');
  assert.deepEqual(minutes([box, busy, busy, box, box]).map((x) => x.reads), [0, 0, 0, 1, 0], 'a slow worker adds no reads');
  const unreadable = { promptCase: 'crash-unreadable' };
  assert.deepEqual(minutes(Array(5).fill(unreadable)).map((x) => x.reads), [0, 1, 1, 1, 0], 'unreadable words are tried again ever less often');
});

test('delivery transactions do not relax the check-in disk-deletion guard', { skip: process.platform === 'win32' && 'the disposable fake CLI requires POSIX' }, (t) => {
  const m = mac(t, { ...on, tell: 'ferry' });
  const r = m.job({ minute: 0, foreignLock: true });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.all.find((x) => x.page === 'on')?.record.mac_id, macId(m.dir));
  const attempts = r.all.filter((x) => x.deleted), held = r.all.filter((x) => x.foreignLockHeld);
  assert.ok(attempts.length > 0 && attempts.every((x) => x.deleted === 'unlinkSync'));
  assert.equal(held.length, attempts.length, 'every unrelated same-name unlink stays refused, including the measuring child');
  assert.ok(held.every((x) => x.foreignLockHeld === 'no removal in a check-in'));
});

test('a delayed post-press read cannot recover a newer heartbeat admission or duplicate its notice', { skip: process.platform === 'win32' && 'the disposable fake CLI requires POSIX' }, async (t) => {
  const m = mac(t, { ...on, tell: 'ferry' });
  const first = m.job({ minute: 0, promptCase: 'delayed-read' });
  assert.equal(first.status, 0, first.stderr);
  const next = m.job({ minute: 1, promptCase: 'delayed-read' });
  assert.equal(next.status, 0, next.stderr);
  assert.equal(next.all.filter((x) => x.heartbeatAdmitted).length, 1);
  const state = path.join(m.dir, 'Library', 'Caches', 'housesitter', 'restart-copilot');
  const { promptDelivery } = await import('../src/prompt-delivery.mjs');
  const current = promptDelivery({ state, causes: [], loginSession: JSON.parse(fs.readFileSync(path.join(state, 'prompt-delivery.json'))).loginSession, now: 1800000000000 + 4 * 60000 });
  assert.deepEqual(current.groups([{ key: 'SecurityAgent 2', owner: 'SecurityAgent', at: new Date(1800000000000).toISOString() }]), [],
    'the receiving heartbeat remains accepted, so a fresh invocation sends no second notice');
});

test('check-in retains snapshot login binding across network waits and post-press replay', { skip: process.platform === 'win32' && 'the disposable fake CLI requires POSIX' }, (t) => {
  for (const loginChange of ['network', 'post-press']) {
    const m = mac(t, { ...on, tell: 'ferry' });
    const promptCase = loginChange === 'network' ? 'live' : 'failed-after-press';
    const first = m.job({ minute: 0, promptCase });
    assert.equal(first.status, 0, first.stderr);
    const next = m.job({ minute: 6, promptCase, loginChange });
    assert.equal(next.status, 0, next.stderr);
    assert.ok(next.all.some((x) => x.loginChanged), `${loginChange}: exercised an actual snapshot boundary`);
    assert.equal(next.all.filter((x) => x.agent && /prompt has|prompts have|prompt is|prompts are/.test(x.text)).length, 0,
      'old-login prompt information never starts a new-login conversation');
  }
});

test('a held prompt ledger does not suppress an unrelated disk notice', { skip: process.platform === 'win32' && 'the disposable fake CLI requires POSIX' }, (t) => {
  const r = mac(t, { ...on, tell: 'ferry' }).job({ minute: 0, free: 10, invalidLedger: true });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /Could not observe prompts: Cannot read prompt-delivery.json.*held.*try again/);
  const notices = r.all.filter((x) => x.agent);
  assert.equal(notices.length, 1);
  assert.match(notices[0].text, /nearly full/);
});

function reportingMac(t) {
  const m = mac(t, { name: 'Studio', agent: 'Ferry', tell: 'ferry' });
  for (const [file, text] of [
    ['.local/bin/ouro-v2', ''],
    ['AgentBundles/ferry.ouro/state/ouro.db', ''],
    ['AgentBundles/ferry.ouro/friends/owner.json', JSON.stringify({ id: 'owner', name: 'Ada', trustLevel: 'family', kind: 'human', externalIds: [{ provider: 'local' }] })],
  ]) {
    const f = path.join(m.dir, file);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, text);
  }
  return m;
}

test('the minute job refreshes requested work while windows are stuck and the full check-in fails', (t) => {
  const m = reportingMac(t);
  m.set({ name: 'The\u00a0Studio', agent: 'Ferry\u200e', tell: 'ferry' });
  const r = m.job({ slowWindows: true, failHealth: true, peers: ['slow', 'desk', 'guest', 'invalid'] });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /health timed out/);
  assert.ok(r.all.some((x) => x.listsBeforeWindows >= 2), r.stderr);
  const sent = r.all.filter((x) => x.listAt);
  assert.deepEqual(sent.slice(0, 2).map((x) => x.report.asks[0].words), ['paint 1', 'paint 2']);
  assert.ok(sent.every((x) => x.listAt === 'desk' && x.report.agent === 'Ferry'));
  const probe = r.all.find((x) => x.probe === 'desk');
  assert.deepEqual([probe.name, probe.agent, probe.full], ['The Studio', 'Ferry', { name: 'The\u00a0Studio', agent: 'Ferry\u200e' }]);
  assert.ok(r.all.filter((x) => x.probe || x.listAt).every((x) => x.redirect === 'error'));
  assert.ok(r.all.filter((x) => x.probe === 'desk').length >= sent.length);
});

test('a list still arrives when each step is slow, and soon after tries that failed', (t) => {
  const run = (peers, pace) => {
    const r = reportingMac(t).job({ peers, pace: { ...pace, hold: peers.length } }), all = r.all.filter((x) => x.probe || x.arrived);
    const first = all.filter((x) => x.arrived).slice(0, peers.length);
    assert.deepEqual(first.map((x) => x.arrived).sort(), peers, r.stderr);
    return { tries: all.slice(0, all.indexOf(first.at(-1))).filter((x) => x.probe).length, seconds: (first.at(-1).at - all[0].at) / 20, at: all.filter((x) => x.probe).map((x) => x.at / 20) };
  };
  assert.equal(run(['den', 'desk'], { answer: { desk: 25, den: 30 }, read: 25, send: 25 }).tries, 2, 'one try for each KVM');
  assert.equal(run(['den', 'desk'], { answer: { desk: 8, den: 12 }, read: 35 }).tries, 2, "an answer that comes while another KVM's list is read is not lost");
  assert.equal(run(['den', 'desk'], { fails: { desk: 1 } }).tries, 3, 'a KVM that has the list is not asked again with one that does not');
  const { tries, seconds } = run(['desk'], { fails: { desk: 3 } });
  assert.equal(tries, 4);
  assert.ok(seconds < 120, `three failed tries held the list back ${seconds} seconds`);
  const { at } = run(['desk'], { answer: { desk: 39 }, fails: { desk: 5 } }), waits = at.slice(1).map((x, i) => x - at[i]);
  assert.ok(Math.max(...waits) < 90, `slow failed tries grew further apart than a minute: ${waits.map(Math.round)}`);
});

test('a check-in that ends with no list anywhere tries once more, and waits no longer when one KVM has it', (t) => {
  const run = (peers, pace) => {
    const r = reportingMac(t).job({ peers, pace }), after = r.all.slice(r.all.findIndex((x) => x.stopping));
    return { arrived: r.all.filter((x) => x.arrived).map((x) => x.arrived), after: after.filter((x) => x.probe).map((x) => x.probe), err: r.stderr };
  };
  const once = run(['desk'], { hangs: 'desk' });
  assert.deepEqual([once.arrived, once.after], [['desk'], ['desk']], once.err);
  const down = run(['desk'], { hangs: 'desk', fails: { desk: 99 } });
  assert.deepEqual([down.arrived, down.after], [[], ['desk']], down.err);
  const other = run(['den', 'desk'], { hangs: 'den' });
  assert.deepEqual([other.arrived, other.after], [['desk'], []], other.err);
});

test('a delayed grant cannot override a refusal on either check-in, even across minutes', (t) => {
  const r = reportingMac(t).job({ peers: ['desk', 'slow'], revoke: true });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.all.filter((x) => x.granted || x.refused || x.readList || x.listAt), [{ granted: true }, { refused: true }]);
  for (const stage of ['probe', 'settings', 'serialization']) {
    const later = reportingMac(t).job({ peers: ['desk', 'slow'], refuseFull: stage });
    assert.equal(later.status, 0, later.stderr);
    assert.deepEqual(later.all.filter((x) => x.blockedAt || x.refusalPosted || x.delayed || x.listAt),
      [{ blockedAt: stage }, { refusalPosted: true }, { delayed: true }]);
    assert.equal(later.all.some((x) => x.readList), stage === 'serialization');
  }
  const next = reportingMac(t).job({ nextTick: true });
  assert.equal(next.status, 0, next.stderr);
  assert.deepEqual(next.all.filter((x) => x.fullStarted || x.refused || x.timedOut || x.granted || x.readList || x.listAt).slice(0, 4),
    [{ fullStarted: true }, { refused: true }, { timedOut: true }, { granted: true }]);
  assert.ok(!next.all.some((x) => x.readList || x.listAt));
});

test('saved KVM addresses still need fresh owner permission when the rest of check-in fails', (t) => {
  const m = reportingMac(t), lists = (r) => r.all.filter((x) => x.listAt).map((x) => x.listAt);
  assert.deepEqual(lists(m.job({ legacy: true })), ['desk'], 'an older KVM can still admit the list at full check-in');
  assert.deepEqual(lists(m.job({ noProbe: true })), ['desk'], 'a timeout cannot lose a full admission');
  assert.deepEqual(lists(m.job({ noProbe: true, denied: true })), []);
  const broken = { offline: true, denySettings: true };
  const r = m.job(broken);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /settings directory refused/);
  assert.deepEqual(lists(r), ['desk']);
  const revoked = m.job({ ...broken, denied: true });
  assert.deepEqual(revoked.all.filter((x) => x.readList || x.listAt), []);
  const unreadable = m.job({ badRead: true });
  assert.match(unreadable.stderr, /records unavailable/);
  assert.deepEqual(lists(unreadable), []);
  assert.deepEqual(lists(m.run(['--uninstall'])), []);
});

test('a first manual check-in creates private state without installing anything', (t) => {
  for (const windows of [[], [{ owner: 'SecurityAgent', id: 7, width: 300 }]]) {
    const m = mac(t), settings = path.dirname(m.config);
    assert.ok(!fs.existsSync(settings));
    const first = m.run([], { windows });
    assert.equal(first.status, 0, first.stdout + first.stderr);
    assert.match(first.stdout, /on the page at https:\/\/desk\.example\.ts\.net:8443/);
    assert.equal(fs.statSync(settings).mode & 0o777, 0o700);
    fs.chmodSync(settings, 0o750);
    const again = m.run([], { windows });
    assert.equal(again.status, 0, again.stdout + again.stderr);
    assert.equal(fs.statSync(settings).mode & 0o777, 0o750, 'existing permissions are not changed');
    for (const r of [first, again]) {
      assert.equal(r.all.filter((x) => x.page === 'on').length, 1);
      assert.deepEqual(r.all.filter((x) => (x.launchctl && !['print', 'print-disabled'].includes(x.launchctl)) || x.here || x.agent), []);
      assert.doesNotMatch(r.stdout, /now checks in every minute|now cleans|your iPhone hears/);
    }
    assert.ok(!fs.existsSync(m.config));
    assert.ok(!fs.existsSync(path.join(m.dir, 'Library', 'LaunchAgents')));
  }
});

test('on a new Mac, --uninstall as the first command says there is nothing to uninstall', (t) => {
  const m = mac(t);
  // Tailscale needn't be there either, nor (112) anybody logged in at the screen: nothing is sent.
  for (const made of [{}, { offline: true }, { printCode: 112 }, { printCode: 112, offline: true }]) {
    const r = m.run(['--uninstall'], made);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(r.stdout, "Nothing to uninstall: this Mac doesn't check in\n");
    assert.equal(r.stderr, '');
    assert.deepEqual(r.all.filter((x) => x.launchctl !== 'print'), []);
  }
  const none = JSON.parse(m.run(['--uninstall', '--json']).stdout);
  assert.deepEqual([none.told, none.nothing_installed, none.spotlight.ok, none.marks.ok], [[], true, true, true]);
  assert.ok(!fs.existsSync(path.join(m.dir, '.config')) && !fs.existsSync(path.join(m.dir, 'Library')), 'and it leaves nothing behind');

  // The restart job's heartbeat adds the memory job too, and keeps it.
  const agents = path.join(m.dir, 'Library', 'LaunchAgents'), jobs = ['heartbeat', 'memory'].map((n) => path.join(agents, `bot.ouro.housesitter.${n}.plist`));
  fs.mkdirSync(agents, { recursive: true });
  for (const f of jobs) fs.writeFileSync(f, '');
  const r = m.run(['--uninstall'], { offline: true });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^Nothing to uninstall/);
  assert.ok(jobs.every((f) => fs.existsSync(f)));
  fs.rmSync(jobs[0]);
  assert.equal(m.run(['--uninstall']).status, 0);
  assert.ok(!fs.existsSync(jobs[1]), 'without the heartbeat, a check-in left it');
});

test('on a new Mac, --uninstall does not mistake an unreadable folder or a job left behind for nothing', (t) => {
  const shut = mac(t).run(['--uninstall'], { shutSettings: true });
  assert.equal(shut.status, 1);
  assert.match(shut.stderr, /settings cannot be read/);
  assert.deepEqual(shut.all, []);

  for (const made of [{ loaded: true }, { rootJob: true }, { printCode: 1 }]) {
    const r = mac(t).run(['--uninstall'], made);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.ok(r.all.some((x) => x.launchctl === 'bootout'));
    assert.ok(r.all.some((x) => x.page === 'gone'));
  }

  const m = mac(t);
  assert.equal(m.run(['--install']).status, 0);
  fs.rmSync(path.dirname(m.config), { recursive: true });
  const r = m.run(['--uninstall', '--json'], { printCode: 112, peers: [] });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const gone = JSON.parse(r.stdout);
  assert.deepEqual([gone.told, gone.nothing_installed], [[], undefined], 'reaching no KVM is not the same answer');
  assert.ok(!fs.existsSync(m.plist));

  assert.equal(m.run([]).status, 0);
  assert.ok(m.run(['--uninstall']).all.some((x) => x.page === 'gone'), 'a check-in by hand is taken off the page');
});

test('a manual check-in stops at a refused settings directory', (t) => {
  const m = mac(t), r = m.run([], { denySettings: true });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /settings directory refused/);
  assert.deepEqual(r.all.filter((x) => x.page || x.launchctl || x.here || x.agent), []);
  assert.ok(!fs.existsSync(m.config));
  assert.ok(!fs.existsSync(m.plist));
});

test('a prompt that cannot be saved in its usual file still reaches the page, by hand and from the minute job', { skip: process.platform === 'win32' && 'the disposable fake CLI requires POSIX' }, (t) => {
  const waiting = 'a password or keychain prompt is waiting on its screen', unsaved = /cannot save which prompts are open/;
  for (const byHand of [true, false]) {
    const m = byHand ? mac(t) : mac(t, { ...on, tell: 'ferry' });
    const usual = path.join(path.dirname(m.config), 'check-in-prompts.json');
    const spare = path.join(m.dir, 'Library', 'Caches', 'housesitter', 'restart-copilot', 'check-in-prompts.json');
    const look = (minute) => {
      const made = { minute, promptCase: 'live' }, r = byHand ? m.run([], made) : m.job(made);
      const { problems } = r.all.find((x) => x.page === 'on').record;
      return { status: r.status, stderr: r.stderr, waiting: problems.includes(waiting), unsaved: problems.some((x) => unsaved.test(x)) };
    };
    fs.mkdirSync(path.dirname(usual), { recursive: true });
    fs.writeFileSync(usual, '[]', { mode: 0o400 });
    for (const [minute, isWaiting] of [[0, false], [1, true], [2, true]]) {
      const r = look(minute);
      assert.deepEqual([r.status, r.waiting, r.unsaved], [0, isWaiting, false], r.stderr);
      assert.match(r.stderr, /Open prompts cannot be saved: EACCES.*They are saved in .*restart-copilot/);
    }
    fs.chmodSync(spare, 0o400);
    const neither = look(3);
    // A launchd job exits 0 for trouble it has told: here, the page.
    assert.deepEqual([neither.status, neither.unsaved], [byHand ? 1 : 0, true], neither.stderr);
    if (!byHand) {
      for (const page of [{ noKvm: true }, { kvmDown: true }]) {
        const untold = m.job({ minute: 3, promptCase: 'live', ...page });
        assert.equal(untold.status, 1, 'no page took it, so agent-health has to see it');
        assert.match(untold.stderr, /open prompts cannot be saved, and no KVM took the check-in/);
      }
    }
    fs.chmodSync(usual, 0o600);
    if (!byHand) assert.equal(m.job({ minute: 3, promptCase: 'live', kvmDown: true }).status, 0, 'an unreachable page alone is no new alarm');
    assert.deepEqual(((r) => [r.status, r.unsaved, /cannot be saved/.test(r.stderr)])(look(4)), [0, false, false]);
    assert.equal(look(5).waiting, true, 'back in the usual file, it is reported as usual');
  }
});

test('on a new Mac the minute job is installed before the iPhone is promised an alert', (t) => {
  const m = mac(t);
  assert.ok(!fs.existsSync(path.dirname(m.config)));
  const r = m.run(installHouse);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /now checks in every minute\n✓ your iPhone hears once if the whole house goes quiet/);
  assert.ok(r.all.some((x) => x.launchctl === 'bootstrap'));
  assert.match(fs.readFileSync(m.plist, 'utf8'), /<key>StartInterval<\/key><integer>60<\/integer>/);
  assert.equal(fs.statSync(path.dirname(m.config)).mode & 0o777, 0o700);
  assert.equal(fs.statSync(m.phones).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(fs.readFileSync(m.phones)), [KEY]);
  assert.deepEqual(m.job({ offline: true }).said, ['ready=true'], 'the next check-in knows the phone even without the KVM');
});

test('on a new Mac without a paired phone the job runs and setup says how to add one', (t) => {
  const m = mac(t), r = m.run(installHouse, { noPhone: true });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.ok(r.all.some((x) => x.launchctl === 'bootstrap'));
  assert.match(r.stdout, /no KVM has your iPhone yet: .*allow notifications/);
  assert.doesNotMatch(r.stdout, /your iPhone hears/);
  assert.equal(JSON.parse(fs.readFileSync(m.config)).fleet.house, 'on');
  assert.deepEqual(r.said, []);
  m.job();
  assert.deepEqual(m.job({ offline: true }).said, ['ready=true'], 'a phone added later is saved without reinstalling');
});

test('reinstalling keeps the chosen name and upgrades a phone saved by an older KVM', (t) => {
  const m = mac(t, { name: 'Studio' });
  fs.writeFileSync(m.phones, JSON.stringify([KEY.split('.')[0]]));
  const r = m.run(installHouse);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(m.config)).fleet, { ...on, agent: 'ferry' });
  assert.deepEqual(JSON.parse(fs.readFileSync(m.phones)), [KEY]);
  assert.deepEqual(r.said, ['ready=true']);
});

test('a failed or held minute job promises neither check-ins nor iPhone alerts', (t) => {
  const failed = mac(t).run(installHouse, { failLoad: true }), held = mac(t, on).run(installHouse, { off: true });
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /launchctl would not load .*bootstrap refused/);
  for (const r of [failed, held]) {
    assert.doesNotMatch(r.stdout, /checks in every minute|will check in for the house|your iPhone hears/);
    assert.deepEqual(r.said, []);
  }
  assert.match(held.stdout, /off on purpose/);
});

test('Housesitter works on this Mac only while its owner lets it, also when Tailscale is down', (t) => {
  const m = mac(t, { name: 'Studio' }), plist = path.join(path.dirname(m.plist), 'bot.ouro.housesitter.hands.plist'), saved = () => JSON.parse(fs.readFileSync(m.config)).fleet.hands;
  m.job();
  assert.ok(!fs.existsSync(plist), 'off until somebody turns it on');
  assert.equal(m.run(['--install', '--hands', 'on']).status, 0);
  assert.match(fs.readFileSync(plist, 'utf8'), /src\/mac-jobs\.mjs<\/string>/);
  assert.equal(saved(), 'on');
  m.job();
  assert.ok(fs.existsSync(plist));
  assert.equal(m.run(['--install', '--hands', 'off'], { words: 9, kvmDown: true }).status, 1, 'no KVM heard it');
  m.job();
  assert.deepEqual([fs.existsSync(plist), saved()], [false, 'off'], 'and it is off all the same');
  m.run(['--install', '--hands', 'on']);
  m.run(['--uninstall']);
  assert.deepEqual([fs.existsSync(plist), saved()], [false, 'off'], 'a later --install does not bring it back');
  assert.match(m.run(['--hands', 'on']).stderr, /give it with --install/);
});

test('a check-in gets through when Tailscale answers in words, at first or every time', (t) => {
  const m = mac(t, { name: 'Studio' }), pages = (r) => r.all.filter((x) => x.page).length;
  const never = m.job({ words: 9 });
  assert.deepEqual([never.status, pages(never)], [TAILNET_UNAVAILABLE_EXIT, 0], 'with no check-in before it there is no KVM to go to');
  assert.match(never.stderr, /answered "The Tailscale CLI failed to start"/);
  const once = m.job({ words: 1 });
  assert.deepEqual([once.status, pages(once)], [0, 1], once.stderr);
  assert.match(once.stderr, /"The Tailscale CLI failed to start" at first/);
  const still = m.job({ words: 9 });
  assert.deepEqual([still.status, pages(still)], [0, 1], still.stderr);
  assert.match(still.stderr, /with the KVMs it named last time/);
  const alone = m.job({ words: 9, kvmDown: true });
  assert.deepEqual([alone.status, pages(alone)], [TAILNET_UNAVAILABLE_EXIT, 0]);
  assert.match(alone.stderr, /check that it runs, then run this again/);
});

test('only a scheduled check-in with a known Tailscale failure uses the external-failure exit', (t) => {
  const m = mac(t, { name: 'Studio' });
  const scheduled = m.job({ offline: true });
  assert.equal(scheduled.status, TAILNET_UNAVAILABLE_EXIT, scheduled.stderr);
  assert.match(scheduled.stderr, /Tailscale is not answering.*then run this again/);
  assert.equal(scheduled.all.some((x) => x.keychainHelper), false, 'no agent to tell, so no keychain check');
  const told = mac(t, { ...on, tell: 'ferry' }).job({ offline: true });
  assert.equal(told.status, TAILNET_UNAVAILABLE_EXIT, told.stderr);
  assert.ok(told.all.some((x) => x.keychainHelper), 'the keychain is still checked without Tailscale');
  const interactive = m.run(['--json'], { offline: true });
  assert.equal(interactive.status, 1);
  assert.equal(JSON.parse(interactive.stdout).code, 'action-failed');
  assert.match(JSON.parse(interactive.stdout).message, /Tailscale is not answering/);
  const unknown = m.job({ tailnetBug: true });
  assert.equal(unknown.status, 1, unknown.stderr);
  assert.match(unknown.stderr, /unknown check-in fault/);
  assert.equal(m.job().status, 0, 'a successful check-in saves a tailnet for fallback');
  const cachedUnknown = m.job({ tailnetBug: true });
  assert.equal(cachedUnknown.status, 1, cachedUnknown.stderr);
  assert.match(cachedUnknown.stderr, /unknown check-in fault/);
  assert.doesNotMatch(cachedUnknown.stderr, /Checking in with the KVMs/);
});

const diskSpace = (r) => r.all.find((x) => x.page).record.problems.filter((p) => p.startsWith('disk '));

test('check-in cleanup permits only its exclusively created keychain lock, never an unrelated deletion', (t) => {
  const m = mac(t, on), seen = path.join(m.dir, 'seen');
  fs.writeFileSync(seen, '');
  const r = spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(loader)}`, '--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import path from 'node:path';
    const state = path.join(process.env.HOME, 'Library', 'Caches', 'housesitter', 'restart-copilot');
    fs.mkdirSync(state, { recursive: true });
    const name = 'keychain-health.' + process.pid + '.00000000-0000-0000-0000-000000000000.lock';
    const own = path.join(state, name);
    fs.writeFileSync(own, '', { flag: 'wx' });
    for (const op of ['rmSync', 'rmdirSync']) assert.throws(() => fs[op](own), /no removal/);
    fs.unlinkSync(own);
    assert.throws(() => fs.unlinkSync(own), { code: 'ENOENT' });
    const foreign = [
      path.join(process.env.HOME, name),
      path.join(state, name.replace('.' + process.pid + '.', '.424242.')),
      own,
    ];
    for (const file of foreign) {
      fs.writeFileSync(file, '');
      assert.throws(() => fs.writeFileSync(file, '', { flag: 'wx' }), { code: 'EEXIST' });
      assert.throws(() => fs.unlinkSync(file), /no removal/);
      assert.ok(fs.existsSync(file));
    }
  `], { encoding: 'utf8', env: { ...process.env, HOME: m.dir, SEEN: seen, MADE_UP: '{"minute":0}' } });
  assert.equal(r.status, 0, r.stderr);
  const all = fs.readFileSync(seen, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(all.filter((x) => x.keychainCleanup).length, 1);
  assert.deepEqual(all.filter((x) => x.deleted).map((x) => x.deleted), ['rmSync', 'rmdirSync', 'unlinkSync', 'unlinkSync', 'unlinkSync']);
});

test('pending or unknown keychain health neither suppresses disk warnings nor misreports an observation failure', (t) => {
  for (const keychain of [{ desktop: true, flags: 0 }, { osStatus: -25293 }]) {
    const m = mac(t, { ...on, tell: 'ferry' });
    const r = m.job({ minute: 0, free: 10, keychain });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.all.filter((x) => x.keychainCleanup).length, 1);
    assert.ok(!r.all.some((x) => x.deleted || x.unexpected));
    assert.match(r.all.find((x) => x.agent).text, /nearly full.*deleted nothing/s);
    const health = JSON.parse(fs.readFileSync(path.join(m.dir, 'Library', 'Caches', 'housesitter', 'restart-copilot', 'keychain-health.json')));
    assert.equal(health.status, keychain.flags === 0 ? 'locked' : 'unknown');
    assert.equal(health.pending.length, keychain.flags === 0 ? 1 : 0);
    if (keychain.flags === 0) assert.match(r.stderr, /could not complete the login-keychain check: Keychain incident notice was not accepted: Prompt delivery held/);
    else assert.equal(r.stderr, '');
    assert.doesNotMatch(r.stderr, /could not observe|no removal/);
  }
});

test('scheduled keychain checks use the configured recipient and agent for one incident and its recovery', (t) => {
  const m = mac(t, { ...on, tell: 'ferry' }, {
    agent: 'gull', prompt_delivery: { protocol: 'housesitter-prompt/1', program: [process.execPath, '--synthetic-keychain-recipient'] },
  });
  const notices = [];
  for (const [minute, flags] of [[0, 0], [5, 0], [10, 1], [15, 1]]) {
    const r = m.job({ minute, keychain: { desktop: true, flags } });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stderr, '');
    notices.push(...r.all.filter((x) => x.keychainRecipient).map((x) => x.keychainRecipient));
    assert.ok(!r.all.some((x) => x.deleted || x.unexpected));
  }
  assert.deepEqual(notices.map((r) => r.agent), ['ferry', 'ferry'], 'check-in must use its own tell agent, not the general default');
  assert.match(notices[0].message, /login keychain: locked/);
  assert.match(notices[1].message, /status answered unlocked.*recovered/);
  assert.equal(notices[1].inbound_key, notices[0].inbound_key.replace(/incident$/, 'recovery'));
  const state = path.join(m.dir, 'Library', 'Caches', 'housesitter', 'restart-copilot');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(state, 'keychain-health.json'))).pending, []);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(state, 'prompt-causes.json'))).causes[0].windows, []);
});

for (const disabled of [false, true]) test(`only this Mac's agent hears once per disk warning, cleaner ${disabled ? 'off' : 'absent'}`, (t) => {
  const cfg = disabled ? { agent: 'gull', launchd_disabled: ['bot.ouro.housesitter.disk-prune', 'bot.ouro.housesitter.build-sweep'], disk_prune: { floor_gib: 310 } } : {};
  const m = mac(t, disabled ? { ...on, agent: 'Gull' } : { ...on, tell: 'ferry' }, cfg);
  if (!disabled) { fs.mkdirSync(path.join(m.dir, '.config', 'housesitter'), { recursive: true }); fs.writeFileSync(path.join(m.dir, '.config', 'housesitter', 'build-sweep-job.json'), '{"by":"hand"}'); } // somebody removed it
  const floor = disabled ? 310 : 200;
  const tick = (minute, free, growth, { measures = false, tells = false, swap } = {}) => {
    const folders = { '~/archive': 300, '~/other': 17, '~/tools': 16, '~/bundles': 1 + growth, '~/Documents': 5 };
    const r = m.job({ minute, free, folders, swap });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stderr, '');
    assert.deepEqual(r.said, ['ready=true']);
    // The page may say that nothing cleans the disk (#1662). It never says how full it is or what is on it.
    assert.deepEqual(diskSpace(r), []);
    assert.doesNotMatch(JSON.stringify(r.all.filter((x) => x.page || x.here)), /GiB|GB free|archive|bundles|swap/i);
    assert.ok(!r.all.some((x) => x.deleted || x.unexpected || (['bootstrap', 'bootout', 'kickstart', 'enable'].includes(x.launchctl) && !x.what.includes('bot.ouro.housesitter.memory')) || x.measured === '~/Documents'));
    assert.equal(r.all.some((x) => x.measuring), measures, `minute ${minute}`);
    const messages = r.all.filter((x) => x.agent);
    assert.deepEqual(messages.map((x) => x.agent), tells ? [disabled ? 'gull' : 'ferry'] : [], `minute ${minute}`);
    return messages[0]?.text;
  };
  tick(0, 650, 0, { measures: true, swap: 30 });
  tick(1, 650, 0, { swap: 31 });
  tick(60, 400, 12, { measures: true, swap: 37 });
  const fast = tick(61, 399, 12, { tells: true, swap: 35 });
  assert.match(fast, /399\.0 GiB free/);
  assert.match(fast, /250\.0 GiB in 59 min/);
  assert.match(fast, /At 2027-01-15T09:00:00\.000Z: .*Swap in use then: 37\.0 GiB \(\+6\.0 GiB since 2027-01-15T08:01:00\.000Z\)/);
  assert.equal(fast.match(/swap/gi).length, 1);
  assert.doesNotMatch(fast, /40\.0 GiB|77\.0 GiB/);
  assert.match(fast, /~\/archive.*300\.0 GiB/);
  assert.match(fast, /~\/bundles.*13\.0 GiB.*\+12\.0 GiB/);
  assert.match(fast, /Never looked at: personal folders/);
  tick(62, 395, 13);
  tick(240, floor, 13, { swap: 'unreadable' });
  tick(241, floor - 1, 14, { measures: true, swap: 8 });
  const low = tick(242, floor - 1, 14, { tells: true });
  assert.ok(low.includes(`below the ${floor}.0 GiB`), low);
  assert.match(low, /1\.0 GiB in 1 min/);
  assert.match(low, /Swap in use then: 8\.0 GiB\./);
  assert.doesNotMatch(low, /\+8\.0 GiB/);
  for (const [i, free] of [floor + 1, floor - 1, floor + 40, floor - 1].entries()) tick(243 + i, free, 15);
  tick(480, 20e9 / 2 ** 30, 16, { swap: 0 });
  const urgent = tick(481, 19.9e9 / 2 ** 30, 16, { measures: true, tells: true, swap: 1 });
  assert.match(urgent, /18\.5 GiB free, nearly full.*Swap in use: 1\.0 GiB \(\+1\.0 GiB since .*sizes follow/);
  const filled = tick(482, 11, 16, { tells: true });
  assert.match(filled, /nearly full.*~\/bundles.*17\.0 GiB \(\+2\.0 GiB\)/);
  assert.doesNotMatch(filled, /sizes follow/);
  tick(483, 2, 16);
  assert.doesNotMatch(fs.readFileSync(path.join(m.dir, 'Library/Caches/housesitter/restart-copilot/told.log'), 'utf8'), /archive|bundles|swap/i);
});

test('a drop and a crossing go out as one message, offline too, and again only after recovery', (t) => {
  const m = mac(t, { ...on, tell: 'ferry' });
  const tick = (minute, free, refuse = false) => {
    const r = m.job({ minute, free, refuse, offline: true, folders: { '~/cache\n"old"': 90 } });
    assert.match(r.stderr, /Tailscale is not answering/);
    if (refuse) assert.match(r.stderr, /did not reach ferry/);
    return r.all.filter((x) => x.agent).map((x) => x.text);
  };
  assert.deepEqual(tick(0, 249), []);
  assert.deepEqual(tick(1, 220), []);
  assert.deepEqual(tick(2, 199), []);
  assert.deepEqual(tick(3, 198, true), []);
  assert.deepEqual(tick(4, 198), [], 'not every minute');
  const [again, ...more] = tick(5, 198);
  assert.deepEqual(more, []);
  assert.match(again, /below the 200\.0 GiB cleaning floor.*Lost 50\.0 GiB in 2 min/);
  assert.match(again, /Could not measure swap then/);
  assert.ok(again.includes('~/cache \\"old\\"'));
  assert.deepEqual(tick(6, 190), []);
  assert.deepEqual(tick(7, 300), []);
  assert.deepEqual(tick(8, 190), []);
  assert.equal(tick(9, 190).length, 1);
});

test('a late message keeps the first growth and rate, through a second warning and a linked parent', (t) => {
  const m = mac(t, { ...on, tell: 'ferry' });
  fs.symlinkSync('Documents', path.join(m.dir, '.copilot'));
  const run = (minute, free, refuse = false) => m.job({ minute, free, refuse, unreadable: true, partly: ['~/growing'],
    folders: { '~/Documents/private': 240, '~/archive': 200, '~/other': 50, '~/tools': 30, '~/growing': minute ? 21 : 1 } });
  const all = [run(0, 650), run(59, 650), run(60, 400), run(61, 400, true), run(62, 199), run(63, 199)];
  assert.ok(!all.some((r) => r.all.some((x) => /Documents|\.copilot/.test(x.measured))));
  const messages = all.flatMap((r) => r.all.filter((x) => x.agent));
  assert.equal(messages.length, 1);
  assert.match(messages[0].text, /199\.0 GiB free, below the 200\.0 GiB.*Lost 451\.0 GiB in 3 min.*~\/growing.*at least 21\.0 GiB \(\+20\.0 GiB/);
});

test('a folder too big to measure in time is named, with its size at the last look', (t) => {
  const m = mac(t, { ...on, tell: 'ferry' }), folders = { '~/bundles': 280, '~/new': 0, '~/small': 3 };
  m.job({ minute: 0, free: 650, swap: 39, folders, slowAtFirst: ['~/bundles'] });
  m.job({ minute: 60, free: 400, swap: 37, folders, slow: ['~/bundles', '~/new'] });
  const [{ text }] = m.job({ minute: 61, free: 400, folders }).all.filter((x) => x.agent);
  assert.match(text, /Lost 250\.0 GiB in 60 min\. Swap in use then: 37\.0 GiB\./);
  assert.match(text, /Not measured in time, so look at these too: "~\/bundles" \(280\.0 GiB last time\),.*"~\/new"/);
});

test('folders are measured at low priority, never the background one a busy Mac can hold for minutes', (t) => {
  const looks = mac(t, { ...on, tell: 'ferry' }).job({ minute: 0, free: 650, folders: { '~/bundles': 1 } }).all.filter((x) => x.measured);
  assert.ok(looks.length);
  for (const x of looks) assert.match(x.by, /^\/usr\/bin\/nice -n 10 \/usr\/bin\/du /);
});

test('measuring that never ends delays a warning by fifteen minutes at most', (t) => {
  const m = mac(t, { ...on, tell: 'ferry' }), folders = { '~/bundles': 280 };
  m.job({ minute: 0, free: 650, folders });
  const told = [60, 61, 74, 75].map((minute) => m.job({ minute, free: 400, folders, stuck: true }).all.filter((x) => x.agent));
  assert.deepEqual(told.map((x) => x.length), [0, 0, 0, 1]);
  assert.match(told[3][0].text, /Folders as they were at .*before this.*~\/bundles.*280\.0 GiB/);
});

test('a small recovery that ends an unsent warning does not mute the bigger fall after it', (t) => {
  const m = mac(t, { ...on, tell: 'ferry' });
  const told = [650, 598, 601, 500, 400].map((free, minute) => m.job({ minute, free, stuck: minute === 1 }).all.filter((x) => x.agent).map((x) => x.text));
  assert.deepEqual(told.slice(0, 4), [[], [], [], []]);
  assert.match(told[4][0], /Lost 150\.0 GiB in 3 min/);
});

test('a clock put back does not hold a warning', (t) => {
  const m = mac(t, { ...on, tell: 'ferry' });
  m.job({ minute: 5000, free: 199, refuse: true, stuck: true });
  assert.equal([0, 1].flatMap((minute) => m.job({ minute, free: 199 }).all.filter((x) => x.agent)).length, 1);
});

test('an urgent retry after the clock moves back identifies the earlier swap reading', (t) => {
  const m = mac(t, { ...on, tell: 'ferry' });
  m.job({ minute: 4999, free: 25, swap: 31 });
  const failed = m.job({ minute: 5000, free: 10, swap: 37, refuse: true });
  assert.match(failed.stderr, /did not reach ferry/);
  const told = m.job({ minute: 0, free: 9, swap: 35 }).all.filter((x) => x.agent);
  assert.equal(told.length, 1);
  assert.match(told[0].text, /9\.0 GiB free, nearly full.*before the clock changed.*Swap in use then: 37\.0 GiB \(\+6\.0 GiB since /i);
});

test('a follow-up at the same clock time still identifies the earlier swap reading', (t) => {
  const m = mac(t, { ...on, tell: 'ferry' });
  const warning = (swap) => m.job({ minute: 0, free: 10, swap }).all.find((x) => x.agent).text;
  assert.match(warning(37), /Swap in use: 37\.0 GiB\..*sizes follow/);
  assert.match(warning(35), /At .*Swap in use then: 37\.0 GiB\./);
});

test('a check-in stopped while it sends a warning sends it again later', (t) => {
  const m = mac(t, { ...on, tell: 'ferry' });
  m.job({ minute: 0, free: 650 });
  m.job({ minute: 1, free: 10, dies: true });
  const next = m.job({ minute: 2, free: 10 });
  assert.deepEqual(diskSpace(next), ['disk 11 GB free, below 20 GB']);
  assert.equal(m.job({ minute: 3, free: 10 }).all.filter((x) => x.agent).length, 1);
});

test('a display name alone gets no private measurements; the usual low-space problem remains', (t) => {
  const m = mac(t, on);
  const r = m.job({ minute: 0, free: 10 });
  assert.ok(!r.all.some((x) => x.agent || x.measured));
  assert.deepEqual(diskSpace(r), ['disk 11 GB free, below 20 GB']);
});

test("the owner's page says the disk is nearly full only while the agent can't be told", (t) => {
  const m = mac(t, { ...on, tell: 'ferry' });
  const tick = (minute, free, refuse = false) => m.job({ minute, free, refuse });
  assert.deepEqual(diskSpace(tick(0, 650)), []);
  assert.deepEqual(diskSpace(tick(1, 10, true)), [], 'the agent is about to be told');
  assert.deepEqual(diskSpace(tick(2, 10, true)), ['disk 11 GB free, below 20 GB']);
  const told = tick(3, 10).all.filter((x) => x.agent);
  assert.equal(told.length, 1);
  assert.match(told[0].text, /nearly full.*\n.*deleted nothing/);
  assert.deepEqual(diskSpace(tick(4, 9)), []);
  assert.deepEqual(diskSpace(tick(600, 9)), [], 'a Mac that slept has still told its agent');
});

test('a warning that cannot be saved is not sent, and the page tells the owner meanwhile', (t) => {
  const m = mac(t, { ...on, tell: 'ferry' });
  const full = m.job({ minute: 0, free: 10, noSpace: true });
  assert.match(full.stderr, /disk full.*try again/);
  assert.ok(!full.all.some((x) => x.agent));
  assert.deepEqual(diskSpace(full), ['disk 11 GB free, below 20 GB']);
  const messages = m.job({ minute: 1, free: 10 }).all.filter((x) => x.agent);
  assert.equal(messages.length, 1);
  assert.match(messages[0].text, /nearly full.*No earlier reading.*Folder sizes: none yet/);
  assert.deepEqual([2, 3].map((minute) => m.job({ minute, free: 9, folders: { '~/bundles': 280 } }).all.filter((x) => x.agent).length), [1, 0], 'the sizes, once');
});

test('only the job that runs each minute reports the agent, never a run by hand', (t) => {
  const m = mac(t, on);
  assert.deepEqual(m.job().said, ['ready=true']);
  for (const args of [[], ['--agent', 'Gull'], ['--kind', 'work']]) {
    const r = m.run(args);
    assert.deepEqual([r.said, r.all.some((x) => x.page === 'on')], [[], true], args.join(' ') || 'a plain check-in');
  }
  assert.deepEqual(m.run(['--agent', 'Gull'], { job: true, launchd: false }).said, [], 'nor one by an agent the job started');
});

test('an install reports the copy once its job is loaded, and not when that failed or the job is off', (t) => {
  const m = mac(t, on), install = ['--install', '--agent', 'Gull'];
  const r = m.run(install);
  assert.deepEqual(r.said, ['ready=true'], r.stderr);
  assert.ok(r.all.findIndex((x) => x.launchctl === 'bootstrap') < r.all.findIndex((x) => x.here) && r.all.some((x) => x.launchctl === 'bootstrap'));
  assert.match(r.stdout, /hears if Gull can't answer on any of its Macs/);
  assert.match(m.run(install, { held: [] }).stdout, /isn't told yet when Gull can't answer/, 'the trial');
  assert.deepEqual([m.run(install, { offline: true }).said, m.run(install, { off: true }).said], [[], []]);
});

test('the job retires the copy when the agent, the house or the Mac changes, and only then', (t) => {
  const m = mac(t, on);
  const [ferry] = m.job().tags;
  assert.deepEqual(m.job({ unsaid: true }).said, [], 'macOS not saying once changes nothing');
  assert.deepEqual(m.job().said, ['ready=true']);
  m.set({ ...on, agent: 'Gull' });
  const renamed = m.job();
  assert.deepEqual([renamed.said, renamed.tags[0]], [['gone', 'ready=true'], ferry]);
  assert.notEqual(renamed.tags[1], ferry);
  assert.deepEqual(m.job({ sleeps: true }).said, ['gone']);
  assert.deepEqual(m.job({ sleeps: true }).said, []);
  assert.deepEqual(m.job().said, ['ready=true']);
  m.set({ ...on, house: 'off' });
  assert.deepEqual(m.job().said, ['gone']);
});

test('uninstalling with the Worker down still takes this Mac off the page, says what is left, and finishes later', (t) => {
  const m = mac(t, on);
  m.job();
  const r = m.run(['--uninstall'], { worker: 'down' });
  assert.deepEqual([r.said, r.all.some((x) => x.page === 'gone')], [['gone'], true]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /may still hear that its agent can't answer/);
  const again = m.run(['--uninstall']);
  assert.deepEqual([again.said, again.status], [['gone'], 0], again.stdout + again.stderr);
  assert.deepEqual(m.run([]).said, [], 'and a check-in by hand does not bring it back');
});

test('a check-in adds build-sweep to a Mac with no cleaner, and to none where somebody switched it off or removed it', (t) => {
  const SWEEP = 'bot.ouro.housesitter.build-sweep', none = "nothing cleans this Mac's disk by itself: run housesitter doctor on it";
  const sweep = (m) => path.join(path.dirname(m.plist), `${SWEEP}.plist`), has = (m) => fs.existsSync(sweep(m));
  const problems = (r) => r.all.find((x) => x.page).record.problems, loads = (r) => r.all.filter((x) => x.launchctl === 'bootstrap' && x.what.includes(SWEEP)).length;

  const fresh = mac(t), first = fresh.run(['--install', '--kind', 'personal']);
  assert.deepEqual([first.status, has(fresh), loads(first), problems(first).includes(none)], [0, true, 1, false], first.stdout + first.stderr);
  assert.match(first.stdout, /build-sweep now cleans idle build output/);
  assert.match(fs.readFileSync(sweep(fresh), 'utf8'), /<string>build-sweep<\/string>\s*<string>--if-due<\/string>/);
  assert.match(fs.readFileSync(sweep(fresh), 'utf8'), /<key>ProcessType<\/key>\s*<string>Interactive</);

  // One that already checked in, on its first run after the update. A check-in by hand adds nothing.
  const joined = mac(t, { name: 'Studio' }), byHand = joined.run([]);
  assert.deepEqual([has(joined), problems(byHand).includes(none)], [false, true]);
  const updated = joined.job();
  assert.deepEqual([has(joined), loads(updated), problems(updated).includes(none)], [true, 1, false], updated.stderr);
  assert.equal(loads(joined.job()), 0, 'once');

  // Removed by hand, in whatever way: no check-in brings it back.
  fs.rmSync(sweep(joined));
  const removed = joined.job();
  assert.deepEqual([has(joined), problems(removed).includes(none)], [false, true]);
  joined.run(['--install']);
  assert.ok(!has(joined));
  fresh.run(['--uninstall']);
  assert.ok(!has(fresh), 'leaving takes out what the check-in added');
  fresh.run(['--install']);
  assert.ok(has(fresh), 'and joining again adds it again');

  const off = mac(t, { name: 'Studio' }, { launchd_disabled: [SWEEP] });
  for (const r of [off.job(), off.run(['--install'])]) assert.deepEqual([has(off), loads(r), problems(r).includes(none)], [false, 0, false], r.stderr);
});

test('a cleaner launchd refuses is said on the page, and is not tried again each minute', (t) => {
  const m = mac(t, { name: 'Studio' }), r = m.job({ failLoad: true });
  assert.match(r.stderr, /was not added: bootstrap refused/);
  assert.ok(r.all.find((x) => x.page).record.problems.some((p) => p.startsWith('nothing cleans')));
  assert.equal(m.job().all.filter((x) => x.launchctl === 'bootstrap').length, 0);
});
