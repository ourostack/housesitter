// The sitter's update runs for real here, against a made-up KVM in a temp folder. Its "restart" only counts; a
// stand-in sitter takes a look a few times a second.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PLUGIN_COMMAND } from '../src/kvm-plugin.mjs';
import { STAMP_RELEASE } from '../src/adopt.mjs';
import { DIR } from '../src/sitter.mjs';
import { readKvmSitter, sitterItem, tellOfUpdates, updateKvm } from '../src/kvm-update.mjs';

const sha = (s) => createHash('sha256').update(s).digest('hex');
const NEW = { 'sitter.py': 'VERSION = "0.3.33"\n# fixed: sitter_sha256\n', 'page.py': '# page\n', 'page/app.js': 'new' };
const release = (version, files = NEW, adopt = {}) => ({
  want: { release: version, sitter: files['sitter.py'].match(/"(.*)"/)[1], files: Object.fromEntries(Object.entries(files).map(([f, s]) => [f, sha(s)])), adopt },
  contents: Object.fromEntries(Object.entries(files).map(([f, s]) => [f, Buffer.from(s).toString('base64')])),
});

function kvm(t, { looks = 'any', plugin = { state: 'missing' } } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kvm-update-'));
  let sitter;
  t.after(async () => {
    if (sitter) await new Promise((r) => { sitter.once('exit', r); if (!sitter.kill('SIGKILL')) r(); });
    fs.rmSync(home, { recursive: true, force: true });
  });
  const read = (f) => fs.readFileSync(path.join(home, f), 'utf8');
  const write = (f, s) => { fs.mkdirSync(path.dirname(path.join(home, f)), { recursive: true }); fs.writeFileSync(path.join(home, f), typeof s === 'string' ? s : JSON.stringify(s)); };
  // The version alone can't show this sitter is old: a fix can land without a new one.
  write('sitter.py', 'VERSION = "0.3.33"\n# old\n'); write('page.py', '# page\n'); write('page/app.js', 'old');
  write('config.json', { name: 'studio', interval_sec: 1 }); write('status.json', { at: Date.now(), sitter: '0.3.33' });
  write('looks.py', `import fcntl, hashlib, json, os, sys, time
home, looks = sys.argv[1:]
n = 0
initial = open(home + "/sitter.py").read()
new = None
while True:
    disk = open(home + "/sitter.py").read()
    if looks == "running-new" and "# fixed" in disk:
        new = disk
    code = initial if looks == "running-old" else new or disk
    if looks != "old" or "# old" in code:
        look = {"at": int(time.time() * 1000), "sitter": code.split('"')[1]}
        if "sitter_sha256" in code:  # the sitters KVMs run today don't say which source they are
            look["sitter_sha256"] = hashlib.sha256(code.encode()).hexdigest()
        lock = open(home + "/state.lock", "a")
        if looks == "taking requests":  # held over both writes, or the update could land between them on a slow machine
            fcntl.flock(lock, fcntl.LOCK_EX)
        json.dump(look, open(home + "/s", "w"))
        os.replace(home + "/s", home + "/status.json")
        if looks == "taking requests":  # each one starts right after a look, and leaves only its id
            n += 1
            json.dump({"seen_ids": [n]}, open(home + "/s", "w"))
            os.replace(home + "/s", home + "/state.json")
        lock.close()
    time.sleep(0.3)
`);
  if (looks !== 'none') sitter = spawn('python3', [path.join(home, 'looks.py'), home, looks], { stdio: 'ignore' });
  const ssh = async (cmd, input) => {
    if (cmd === PLUGIN_COMMAND) return { status: 0, stdout: JSON.stringify(plugin) };
    assert.equal(cmd, 'python3 -IB -');
    return spawnSync('python3', ['-IB', '-'], { input, encoding: 'utf8' });
  };
  const restarts = () => (fs.existsSync(path.join(home, 'restarts')) ? read('restarts').length : 0);
  const go = (b = release('0.6.230'), o = {}) => updateKvm({ name: 'studio', ssh, home, b, restart: `printf x >> '${home}/restarts'`, proc: path.join(home, 'proc'), wait: 1, ...o });
  return { home, read, write, ssh, restarts, go, look: (b = release('0.6.230')) => readKvmSitter(ssh, null, { home, b }) };
}

test('a sitter behind the release is said to be, then updated and read back, and keeps its settings', async (t) => {
  const k = kvm(t);
  assert.match(sitterItem(await k.look(), 'studio').text, /behind release 0\.6\.230; update with housesitter update-kvm studio/);
  const dry = await k.go(undefined, { dryRun: true });
  assert.match(dry.text, /would be updated/);
  assert.equal(k.read('page/app.js'), 'old');
  const r = await k.go();
  assert.equal(r.ok, true, r.text);
  assert.deepEqual([k.read('sitter.py'), k.read('page/app.js'), k.read('config.json'), k.restarts()], [NEW['sitter.py'], 'new', '{"name":"studio","interval_sec":1}', 1]);
  assert.match(k.read('sitter.py.previous'), /# old/);
  assert.equal((await k.look()).state, 'current');
  // The next release only changes a file of the page's, which is read for each request.
  const next = await k.go(release('0.6.231', { ...NEW, 'page/app.js': 'newer' }));
  assert.deepEqual([next.ok, k.read('page/app.js'), k.restarts()], [true, 'newer', 1]);
  // One the page doesn't know yet is served only after a restart.
  await k.go(release('0.6.232', { ...NEW, 'page/app.js': 'newer', 'page/more.js': 'more' }));
  assert.equal(k.restarts(), 2);
  // A second Mac on an older release leaves it alone.
  assert.equal((await k.go()).sitter.state, 'newer');
  assert.equal(k.read('page/app.js'), 'newer');
});

test('it never restarts the sitter in setup mode, while the Mac starts, or during an unlock or power cycle', async (t) => {
  const now = Date.now();
  const cases = {
    'setup mode': ['setup.json', { until: now + 60000 }],
    'last 10 minutes': ['state.json', { ledger: [{ kind: 'unlock', at: now - 5000, result: 'started' }] }],
    starting: ['state.json', { boot: { pending: now - 20 * 60000, boot_at: now - 20 * 60000 } }],
    'busy with a request': ['status.json', { at: now - 200000, sitter: '0.3.33' }],
    'from the app': ['control', ''],
    'what someone asked': ['proc/42/cmdline', 'python3\0/x/sitter.py\0do\0power_cycle\0'],
  };
  for (const [why, [file, body]] of Object.entries(cases)) {
    const k = kvm(t, { looks: 'none' });
    k.write(file, body);
    const r = await k.go();
    assert.deepEqual([r.ok, r.later, k.restarts()], [false, true, 0], why);
    assert.match(r.text, new RegExp(why));
    assert.match(k.read('sitter.py'), /# old/, why);
  }
  // None of these is a reason to wait.
  const k = kvm(t);
  k.write('setup.json', { until: now - 1 });
  k.write('state.json', { ledger: [{ kind: 'unlock', at: now - 3600000, result: 'started' }, { kind: 'notify', at: now }], boot: { boot_at: null, pending: now - 2 * 3600000 } });
  k.write('proc/42/cmdline', 'python3\0/x/sitter.py\0do\0status\0');
  k.write('proc/43/cmdline', 'python3\0/x/sitter.py\0npu-worker\0/x/npu/clock.rknn\0');
  assert.equal((await k.go()).ok, true);
});

test('a power cycle whose safety checks have only begun leaves no record, and is not cut short', async (t) => {
  for (const looks of ['none', 'taking requests']) {
    const k = kvm(t, { looks });
    const r = await k.go();
    assert.deepEqual([r.later, k.restarts()], [true, 0], looks);
    assert.match(r.text, /busy with a request/);
  }
});

test("a sitter that holds its lock is starting something, so the update waits for it and then sees what it was", async (t) => {
  const k = kvm(t);
  const holder = spawn('python3', ['-c', `import fcntl, json, sys, time
f = open(sys.argv[1] + "/state.lock", "a"); fcntl.flock(f, fcntl.LOCK_EX); print("held", flush=True); time.sleep(1.5)
json.dump({"ledger": [{"kind": "power_cycle", "at": int(time.time() * 1000), "result": "started"}]}, open(sys.argv[1] + "/state.json", "w"))`, k.home]);
  await new Promise((r) => holder.stdout.once('data', r));
  const r = await k.go();
  assert.deepEqual([r.later, k.restarts()], [true, 0]);
});

test('a sitter that takes no look is put back, not tried again each hour, and told once', async (t) => {
  const k = kvm(t, { looks: 'old' });
  // Its last look is minutes old by then, and the Mac it should unlock is starting.
  const restart = `printf x >> '${k.home}/restarts'; python3 -c 'import json, sys, time; at = int(time.time() * 1000); json.dump({"at": at - 300000, "sitter": "0.3.33"}, open(sys.argv[1] + "/status.json", "w")); json.dump({"boot": {"pending": at, "boot_at": at}}, open(sys.argv[1] + "/state.json", "w"))' '${k.home}'`;
  const r = await k.go(undefined, { restart });
  assert.match(r.text, /the old one was put back and is looking again/);
  fs.unlinkSync(path.join(k.home, 'state.json'));
  assert.deepEqual([k.read('page/app.js'), k.restarts()], ['old', 2]);
  assert.match(k.read('sitter.py'), /# old/);
  assert.match(sitterItem(await k.look(), 'studio').text, /tried and put back/);
  const again = await k.go(undefined, { retry: false });
  assert.deepEqual([again.ok, k.restarts()], [false, 2]);
  const sent = [], tell = async (s) => { sent.push(s); return { ok: true }; };
  const kept = await tellOfUpdates([again], await tellOfUpdates([r], {}, tell), tell);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /To try again: housesitter update-kvm studio\.$/);
  assert.deepEqual(await tellOfUpdates([{ name: 'studio', ok: true, whys: {}, sitter: { state: 'current' }, release: '0.6.230' }], kept, tell), {});
  assert.equal(sent.length, 2);
  assert.equal(sent[1], "studio's KVM: its sitter is up to date again with release 0.6.230.");
  await k.go(undefined, { restart });
  assert.equal(k.restarts(), 4, 'a run by hand tries again');
});

test('a same-version old sitter still running after a failed restart is not reported as updated', async (t) => {
  const k = kvm(t, { looks: 'running-old' });
  const r = await k.go();
  assert.equal(r.ok, false, r.text);
  assert.match(r.text, /took no look/);
  assert.match(k.read('sitter.py'), /# old/);
});

test('a same-version new sitter cannot confirm that rollback restarted the old one', async (t) => {
  const k = kvm(t, { looks: 'running-new' });
  const restart = `if [ -f '${k.home}/first' ]; then printf x >> '${k.home}/restarts'; else touch '${k.home}/first'; sleep 0.4; exit 1; fi`;
  const r = await k.go(undefined, { restart });
  assert.equal(r.sitter.back, false, r.text);
  assert.match(k.read('sitter.py'), /# old/);
});

test('a failed update waits to roll back while the app is in use', async (t) => {
  const k = kvm(t, { looks: 'old' });
  const r = await k.go(undefined, { restart: `printf x >> '${k.home}/restarts'; touch '${k.home}/control'` });
  assert.equal(r.later, false, r.text);
  assert.match(r.text, /took no look; waiting to put the old one back: someone is using/);
  assert.equal(k.restarts(), 1);
  assert.equal(k.read('sitter.py'), NEW['sitter.py']);
  assert.match(sitterItem(await k.look(), 'studio').text, /waiting to put the old one back/);
  fs.unlinkSync(path.join(k.home, 'control'));
  const recovered = await k.go(release('0.6.231', { ...NEW, 'sitter.py': 'VERSION = "0.3.33"\n# newer\n' }), { retry: false });
  assert.match(recovered.text, /release 0\.6\.230's sitter took no look.*old one was put back/);
  const sent = [], tell = async (s) => { sent.push(s); return { ok: true }; };
  await tellOfUpdates([recovered], await tellOfUpdates([r], {}, tell), tell);
  assert.equal(sent.length, 1);
  assert.equal(k.restarts(), 2);
  assert.match(k.read('sitter.py'), /# old/);
});

test('a sitter that died at its start is put back after one wait, though its last look is minutes old by then', async (t) => {
  const k = kvm(t, { looks: 'old' });
  const at = `${k.home}/at`;
  await k.go(undefined, { wait: 5, restart: `date +%s >> '${at}'; [ "$(wc -l < '${at}')" -gt 1 ] || python3 -c 'import json, sys, time; json.dump({"at": int(time.time() * 1000) - 240000, "sitter": "0.3.33"}, open(sys.argv[1] + "/status.json", "w"))' '${k.home}'` });
  const [first, second] = k.read('at').trim().split('\n').map(Number);
  assert.ok(second - first < 9, `${second - first} s`);
});

test('new files whose sitter was never restarted are not called up to date', async (t) => {
  const k = kvm(t, { looks: 'none' });
  for (const [f, s] of Object.entries(NEW)) k.write(f, s);
  k.write('release.json', { release: '0.6.230' });
  assert.equal((await k.look()).state, 'current', 'adopt may still be on its way to the restart');
  fs.utimesSync(path.join(k.home, 'sitter.py'), 1, 1);
  assert.equal((await k.look()).state, 'behind');
  k.write('status.json', { at: 1, sitter: '0.3.33' }); // and it has died since
  const r = await k.go();
  assert.match(r.text, /took no look after a restart\. Check it now: housesitter doctor studio/);
  assert.equal(k.restarts(), 1);
  const again = await k.go(undefined, { retry: false });
  assert.deepEqual([again.ok, k.restarts(), k.read('sitter.py')], [false, 1, NEW['sitter.py']]);
  const looking = `printf x >> '${k.home}/restarts'; printf '{"at": %s000, "sitter": "0.3.33", "sitter_sha256": "${sha(NEW['sitter.py'])}"}' "$(($(date +%s) + 1))" > '${k.home}/status.json'`;
  assert.equal((await k.go(undefined, { restart: looking })).ok, true);
  assert.equal(k.restarts(), 2);
});

test('a sitter an interrupted adopt never started is tried only when the one still running can come back', async (t) => {
  for (const kept of [true, false]) {
    const k = kvm(t, { looks: 'running-old' });
    const first = k.read('status.json');
    while (k.read('status.json') === first) await new Promise((r) => { setTimeout(r, 50); }); // it runs the old one now
    if (kept) k.write('sitter.py.previous', k.read('sitter.py'));
    for (const [f, s] of Object.entries(NEW)) k.write(f, s);
    k.write('release.json', { release: '0.6.230' });
    fs.utimesSync(path.join(k.home, 'sitter.py'), 1, 1);
    const r = await k.go();
    assert.match(r.text, kept ? /the old one was put back and is looking again/ : /there is no way back/);
    assert.equal(k.restarts(), kept ? 2 : 0);
    assert.match(k.read('sitter.py'), kept ? /# old/ : /# fixed/);
  }
});

test('an update cut off half way is left to the Mac that began it, for two hours', async (t) => {
  const k = kvm(t, { looks: 'running-old' });
  const next = release('0.6.231', { ...NEW, 'sitter.py': 'VERSION = "0.3.33"\n# next: sitter_sha256\n' });
  await k.go(next, { restart: 'kill -9 $PPID' });
  assert.deepEqual([(await k.look()).state, (await k.look(next)).state], ['newer', 'behind']);
  fs.utimesSync(path.join(k.home, 'release.json'), 1, 1);
  assert.equal((await k.look()).state, 'behind');
});

test('a release that brings back an older sitter version reaches the KVM', async (t) => {
  const k = kvm(t);
  await k.go(release('0.6.231', { ...NEW, 'sitter.py': 'VERSION = "0.3.34"\n# bad: sitter_sha256\n' }));
  assert.match(k.read('sitter.py'), /# bad/);
  assert.equal((await k.go()).sitter.state, 'newer');
  assert.equal((await k.go(release('0.6.232'))).ok, true);
  assert.equal(k.read('sitter.py'), NEW['sitter.py']);
});

test('a new sitter that takes its first look while the way back waits is kept', async (t) => {
  const k = kvm(t, { looks: 'old' });
  const slow = spawn('python3', ['-c', `import json, os, sys, time
home, sha = sys.argv[1:]
while not os.path.exists(home + "/control"): time.sleep(0.05)
while '"rollback": true' not in open(home + "/release.json").read(): time.sleep(0.02)
json.dump({"at": int(time.time() * 1000), "sitter": "0.3.33", "sitter_sha256": sha}, open(home + "/s2", "w")); os.replace(home + "/s2", home + "/status.json")`, k.home, sha(NEW['sitter.py'])]);
  t.after(() => slow.kill());
  const r = await k.go(undefined, { restart: `printf x >> '${k.home}/restarts'; touch '${k.home}/control'` });
  assert.deepEqual([r.ok, k.restarts(), k.read('sitter.py')], [true, 1, NEW['sitter.py']], r.text);
});

test('an update still running after the connection dropped is waited for, not called a failure', async (t) => {
  const k = kvm(t);
  let asked = 0, holder;
  t.after(() => holder?.kill());
  const ssh = async (cmd, input) => {
    if (cmd !== PLUGIN_COMMAND && ++asked === 2) {
      holder = spawn('python3', ['-c', 'import fcntl, sys, time\nf = open(sys.argv[1] + "/update.lock", "a"); fcntl.flock(f, fcntl.LOCK_EX); print("held", flush=True); time.sleep(60)', k.home]);
      await new Promise((r) => holder.stdout.once('data', r));
      return { status: 255 };
    }
    return k.ssh(cmd, input);
  };
  const r = await updateKvm({ name: 'studio', ssh, home: k.home, b: release('0.6.230') });
  assert.deepEqual([r.ok, r.later], [false, true], r.text);
  assert.match(r.text, /not updated yet: it is still being updated/);
});

test("adopt's sitter, put here while an update waited for its own, is not replaced or called failed", async (t) => {
  const k = kvm(t, { looks: 'none' });
  k.write('status.json', { at: 1 });
  await k.go(undefined, { restart: `printf x >> '${k.home}/restarts'; printf 'VERSION = "0.3.33"\n# adopted\n' > '${k.home}/sitter.py'` });
  assert.match(k.read('sitter.py'), /# adopted/);
  assert.deepEqual([k.restarts(), JSON.parse(k.read('release.json')).failed], [1, undefined]);
});

test('a new sitter that was only slow to look is kept, not put back an hour later', async (t) => {
  const k = kvm(t, { looks: 'old' });
  await k.go(undefined, { restart: `printf x >> '${k.home}/restarts'; touch '${k.home}/control'` });
  fs.unlinkSync(path.join(k.home, 'control'));
  k.write('status.json', { at: Date.now(), sitter: '0.3.33', sitter_sha256: sha(NEW['sitter.py']) });
  const r = await k.go(undefined, { retry: false });
  assert.deepEqual([r.ok, r.sitter.state, k.restarts(), k.read('sitter.py')], [true, 'current', 1, NEW['sitter.py']], r.text);
});

test('a Mac on an older release puts a broken newer sitter back too', async (t) => {
  const k = kvm(t, { looks: 'old' });
  await k.go(release('0.6.231', { ...NEW, 'sitter.py': 'VERSION = "0.3.34"\n# broken: sitter_sha256\n' }), { restart: `touch '${k.home}/control'` });
  assert.match(k.read('sitter.py'), /# broken/);
  fs.unlinkSync(path.join(k.home, 'control'));
  const r = await k.go(undefined, { retry: false });
  assert.match(r.text, /release 0\.6\.231's sitter took no look.*put back and is looking again/);
  assert.match(k.read('sitter.py'), /# old/);
});

test('two Macs on different releases do not take turns trying sitters that failed', async (t) => {
  const k = kvm(t, { looks: 'old' });
  const next = release('0.6.231', { ...NEW, 'sitter.py': 'VERSION = "0.3.33"\n# also broken\n' });
  for (const b of [undefined, next, undefined, next]) await k.go(b, { retry: false });
  assert.equal(k.restarts(), 4, 'two tries, each put back once');
  // One that works in between doesn't make the others worth another try.
  await k.go(release('0.6.229', { ...NEW, 'sitter.py': 'VERSION = "0.3.33"\n# old, but works\n' }), { retry: false });
  assert.match((await k.go(undefined, { retry: false })).text, /release 0\.6\.230's sitter was tried before/);
  assert.deepEqual([k.restarts(), k.read('sitter.py')], [5, 'VERSION = "0.3.33"\n# old, but works\n']);
});

test('a disk that fills during an update changes nothing the sitter runs', async (t) => {
  const k = kvm(t);
  fs.mkdirSync(path.join(k.home, 'page/app.js.update')); // the last file can't be written
  const r = await k.go();
  assert.equal(r.ok, false);
  assert.deepEqual([k.read('sitter.py'), k.restarts()], ['VERSION = "0.3.33"\n# old\n', 0]);
  fs.rmdirSync(path.join(k.home, 'page/app.js.update'));
  assert.equal((await k.go()).ok, true);
});

test('an interrupted page-only update finishes without restarting the sitter', async (t) => {
  const k = kvm(t, { looks: 'none' });
  k.write('sitter.py', NEW['sitter.py']);
  k.write('page/app.js', NEW['page/app.js']);
  k.write('before-update/page/app.js', 'old');
  k.write('release.json', { pending: { 'page/app.js': true }, pending_restart: false });
  const r = await k.go();
  assert.equal(r.ok, true, r.text);
  assert.equal(k.restarts(), 0);
});

test('an interrupted rollback is finished by the hourly update, not retried as a new release', async (t) => {
  const k = kvm(t, { looks: 'old' });
  const command = `if [ -f '${k.home}/first' ]; then kill -9 $PPID; else touch '${k.home}/first'; fi`;
  const interrupted = await k.go(undefined, { restart: command });
  assert.match(interrupted.text, /waiting to put the old one back/);
  assert.doesNotMatch(interrupted.text, /was tried before and put back/);
  assert.match(k.read('sitter.py'), /# old/);
  const recovered = await k.go(undefined, { retry: false });
  assert.match(recovered.text, /old one was put back/);
  assert.equal(k.restarts(), 1);
  assert.match(k.read('sitter.py'), /# old/);
  assert.equal((await k.go(undefined, { retry: false })).sitter.failed, true);
  assert.equal(k.restarts(), 1);
});

test('a failed release tried again by hand and cut off is put back by the hourly run', async (t) => {
  const k = kvm(t, { looks: 'old' });
  await k.go();
  await k.go(undefined, { restart: 'kill -9 $PPID' });
  assert.equal(k.read('sitter.py'), NEW['sitter.py']);
  k.write('status.json', { at: 1 }); // it died at its start
  const r = await k.go(undefined, { retry: false });
  assert.match(r.text, /the old one was put back and is looking again/);
  assert.match(k.read('sitter.py'), /# old/);
});

test('an adopt from a newer release during the wait keeps its files', async (t) => {
  const k = kvm(t, { looks: 'none' });
  spawn('python3', ['-c', `import json, os, sys, time
home = sys.argv[1]
time.sleep(0.8)
json.dump({"release": "0.6.240"}, open(home + "/release.json", "w"))
open(home + "/sitter.py", "w").write('VERSION = "0.3.33"\\n# newest\\n')
json.dump({"at": int(time.time() * 1000)}, open(home + "/s", "w")); os.replace(home + "/s", home + "/status.json")`, k.home]);
  const r = await k.go(undefined, { wait: 20 });
  assert.deepEqual([r.sitter.state, k.restarts()], ['newer', 0], r.text);
  assert.match(k.read('sitter.py'), /# newest/);
});

test('a newer adopt arriving as the update finishes keeps its release stamp', async (t) => {
  const k = kvm(t);
  const marker = path.join(k.home, 'finalizing');
  const stamp = STAMP_RELEASE.replaceAll(DIR, k.home);
  const adopt = spawn('/bin/sh', ['-c', `while [ ! -f '${marker}' ]; do sleep 0.02; done; printf '{"release":"0.6.240"}' | { ${stamp}; }`], { timeout: 10000 });
  t.after(() => adopt.kill());
  const ssh = async (cmd, input) => {
    if (cmd === PLUGIN_COMMAND) return { status: 0, stdout: '{"state":"missing"}' };
    const hook = `original_put = put
def put(path, data, mode=None):
    if path == home_for_test / STAMP and json.loads(data).get("release") == "0.6.230" and "pending" not in json.loads(data):
        (home_for_test / "finalizing").touch()
        time.sleep(0.7)
    return original_put(path, data, mode)
home_for_test = Path(${JSON.stringify(k.home)})
`;
    return spawnSync('python3', ['-IB', '-'], { input: input.replace('\nmain(', `\n${hook}\nmain(`), encoding: 'utf8' });
  };
  await updateKvm({ name: 'studio', ssh, home: k.home, b: release('0.6.230'), restart: ':', proc: path.join(k.home, 'proc'), wait: 1 });
  assert.equal(await new Promise((resolve) => adopt.once('exit', resolve)), 0);
  assert.equal(JSON.parse(k.read('release.json')).release, '0.6.240');
});

test('an adopt that replaces the Python files during the wait leaves only page assets and needs no restart', async (t) => {
  const k = kvm(t, { looks: 'none' });
  const adopt = spawn('python3', ['-c', `import json, os, sys, time
home = sys.argv[1]
time.sleep(0.5)
open(home + "/sitter.py", "w").write('VERSION = "0.3.33"\\n# fixed: sitter_sha256\\n')
json.dump({"at": int(time.time() * 1000), "sitter": "0.3.33"}, open(home + "/s", "w"))
os.replace(home + "/s", home + "/status.json")`, k.home]);
  t.after(() => adopt.kill());
  const r = await k.go();
  assert.equal(r.ok, true, r.text);
  assert.equal(k.restarts(), 0);
  assert.equal(k.read('page/app.js'), 'new');
});

test('an update cut off before the restart is finished by the next run, or put back from what it kept', async (t) => {
  for (const looks of ['any', 'old']) {
    const k = kvm(t, { looks });
    await k.go(undefined, { restart: 'kill -9 $PPID' });
    assert.deepEqual([k.read('sitter.py'), (await k.look()).state], [NEW['sitter.py'], 'behind']);
    if (looks === 'old') k.write('status.json', { at: 1 }); // the new sitter never looked
    const r = await k.go();
    assert.equal(r.ok, looks === 'any', r.text);
    assert.equal(k.read('sitter.py'), looks === 'any' ? NEW['sitter.py'] : 'VERSION = "0.3.33"\n# old\n');
    assert.equal(k.read('page/app.js'), looks === 'any' ? 'new' : 'old');
  }
});

test('a KVM that keeps an update waiting is told of once, after a day', async () => {
  const sent = [], tell = async (s) => { sent.push(s); return { ok: true }; };
  const r = { name: 'studio', ok: false, later: true, whys: { sitter: 'waiting' }, text: "studio's KVM: setup mode is on" };
  let st = await tellOfUpdates([r], {}, tell, 1);
  assert.equal(sent.length, 0);
  st = await tellOfUpdates([r], st, tell, 86400002);
  await tellOfUpdates([r], st, tell, 90000000);
  assert.equal(sent.length, 1);
});

test('a clock model only adopt can replace, and a plugin that needs repair, are each told once with their own fix', async (t) => {
  const k = kvm(t, { plugin: { state: 'behind', problem: 'exchange', version: '0.1.0' } });
  k.write('npu/clock.rknn', 'old model');
  const b = release('0.6.230', NEW, { 'npu/clock.rknn': sha('new model'), '/etc/init.d/no-such-script': sha('x') });
  const r = await k.go(b);
  assert.match(r.text, /its clock models are older .* housesitter adopt studio/);
  assert.match(r.text, /Could not confirm the update\..* then run housesitter update-kvm studio/);
  assert.match(sitterItem(await k.look(b), 'studio').text, /clock models are not; housesitter adopt studio/);
  const sent = [], tell = async (s) => { sent.push(s); return { ok: true }; };
  let st = {};
  for (const w of [r.whys, { ...r.whys, sitter: 'waiting' }, r.whys, { sitter: 'unreached' }, r.whys]) st = await tellOfUpdates([{ ...r, whys: w }], st, tell);
  assert.equal(sent.length, 1);
});

test('without root here, only an older version is called behind', async () => {
  const b = release('0.6.230');
  assert.equal((await readKvmSitter(null, { sitter: '0.3.32' }, { b })).state, 'behind');
  const same = await readKvmSitter(null, { sitter: '0.3.33' }, { b });
  assert.match(sitterItem(same, 'studio').text, /needs a Mac with the KVM's root key/);
});

test('tools that started before the plugin was replaced are counted, without the watcher, which is not the agent\'s to start', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kvm-tools-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const plugin = path.join(root, 'plugins/housesitter'), swapped = path.join(root, '.housesitter-x/next'), proc = path.join(root, 'proc');
  for (const d of [path.join(plugin, '.claude-plugin'), swapped, proc]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(plugin, '.claude-plugin/plugin.json'), '{}');
  fs.utimesSync(path.join(plugin, '.claude-plugin/plugin.json'), Date.now() / 1000 - 100, Date.now() / 1000 - 100);
  fs.writeFileSync(path.join(proc, 'uptime'), '1000.0 1\n');
  const hz = Number(spawnSync('getconf', ['CLK_TCK'], { encoding: 'utf8' }).stdout);
  const run = (pid, argv, cwd, started) => {
    fs.mkdirSync(path.join(proc, pid));
    fs.writeFileSync(path.join(proc, pid, 'cmdline'), `${argv.join('\0')}\0`);
    fs.symlinkSync(cwd, path.join(proc, pid, 'cwd'));
    fs.writeFileSync(path.join(proc, pid, 'stat'), `${pid} (py (x)) S ${Array(18).fill(0).join(' ')} ${started * hz} 0`);
  };
  run('1', ['python3', 'mcp/server.py'], swapped, 100); // started in the folder that was swapped out
  run('2', ['python3', path.join(plugin, 'mcp/server.py')], root, 100); // before the update
  run('5', ['python3', path.join(plugin, 'watch.py')], root, 100);
  run('3', ['python3', 'mcp/server.py'], plugin, 950); // after it
  run('4', ['python3', '/elsewhere/other.py'], root, 100);
  const script = `${fs.readFileSync('device/kvm-plugin.py', 'utf8')}\nprint(old_tools(Path(${JSON.stringify(plugin)}), Path(${JSON.stringify(proc)})))\n`;
  assert.equal(spawnSync('python3', ['-IB', '-'], { input: script, encoding: 'utf8' }).stdout.trim(), '2');
});
