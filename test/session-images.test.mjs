// `disk_prune.session_images`: which disk images of made-up Copilot sessions go, and that nothing else of a session does.
import './setup.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildSweep, buildSweepSummary, diskPruneSettings, realDiskDeps } from '../src/disk-prune.mjs';
import { builtOn, sweepSessionImages } from '../src/session-images.mjs';
import { FINISHED, MID_TURN } from './fake_app.mjs';

const HOUR = 3600000, GIB = 2 ** 30, ON = diskPruneSettings({ session_images: true });
const qcow2 = (base = '') => { const b = Buffer.alloc(4096); b.write('QFI\xfb', 0, 'latin1'); b.writeUInt32BE(3, 4); if (base) { b.writeBigUInt64BE(512n, 8); b.writeUInt32BE(Buffer.byteLength(base), 16); b.write(base, 512); } return b; };

// A file's status-change time can't be set, so the sweep's clock runs two days ahead: what is made now is two days old.
function mac() {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'images-'))), root = path.join(home, '.copilot', 'session-state'), now = Date.now() + 48 * HOUR, lines = [];
  let n = 0;
  const session = (events = FINISHED) => {
    const dir = path.join(root, `00000000-0000-0000-0000-${String(++n).padStart(12, '0')}`);
    const put = (name, what = 'x'.repeat(4096), at) => { const f = path.join(dir, name); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, what); if (at) fs.utimesSync(f, at / 1000, at / 1000); return f; };
    put('events.jsonl', `${events.map(([type, data]) => JSON.stringify({ type, data: data ?? {}, timestamp: new Date().toISOString() })).join('\n')}\n`);
    return { dir, put };
  };
  const deps = { ...realDiskDeps({ home, state: path.join(home, 'st'), sharedTmp: path.join(home, 'tmp'), claudeTmp: path.join(home, 'tmp'), repoRoots: [], laneRoots: [] }), now: () => now, usage: () => ({ free: 300 * GIB, size: 460 * GIB }), sweepLog: () => {} };
  const sweep = (t = ON, opts = {}, more = {}, others = {}) => buildSweep({ ...opts, t }, { ...deps, ...others, sessionImages: { ...deps.sessionImages, ...more } }, (l) => lines.push(l));
  const left = () => fs.readdirSync(root, { recursive: true, withFileTypes: true }).filter((e) => !e.isDirectory()).map((e) => path.relative(root, path.join(e.parentPath, e.name))).sort();
  return { home, now, lines, deps, session, sweep, left, done: () => fs.rmSync(home, { recursive: true, force: true }) };
}
const holding = async (file, args = [], cwd = undefined) => {
  const p = spawn(process.execPath, ['-e', 'const f = process.env.HOLD; if (f) globalThis.h = require("fs").openSync(f, "r"); console.log("up"); setInterval(() => {}, 1000)', ...args], { cwd, env: { ...process.env, HOLD: file }, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((ok) => p.stdout.once('data', ok));
  return p;
};
const loses = async (m, files, ...how) => { const before = m.left(), r = await m.sweep(...how); assert.deepEqual(before.filter((f) => !m.left().includes(f)), files.map((f) => path.relative(path.join(m.home, '.copilot', 'session-state'), f)).sort()); return r; };

test('a finished session loses its closed, old disk images and nothing else; one still working loses nothing', async () => {
  const m = mac(), kids = [];
  try {
    const s = m.session(), hour = m.now - HOUR;
    const gone = ['old.img', 'deep/er/rootfs.CPIO', 'os.iso', 'vm.qcow2'].map((f) => s.put(`files/${f}`));
    for (const f of ['make.sh', 'root.tar', 'notes.img.md', 'src/.git/HEAD', 'src/fixtures/disk.img']) s.put(`files/${f}`);
    s.put('session.db'); s.put('images/shot.img'); s.put('disk.img');
    s.put('files/recent.img', 'x', hour);
    const used = m.session(); used.put('files/beside.img');
    kids.push(await holding(s.put('files/open.img')), await holding('', [`file=${used.put('files/named.img')},if=virtio`]), await holding('', ['near.img'], path.dirname(path.dirname(m.session().put('files/near.img')))));
    fs.linkSync(s.put('files/linked.img'), path.join(m.home, 'elsewhere.img'));
    const outside = path.join(m.home, 'mine.img'); fs.writeFileSync(outside, 'x'); fs.symlinkSync(outside, path.join(s.dir, 'files', 'link.img'));
    m.session(MID_TURN).put('files/busy.img');
    m.session([...FINISHED, ...MID_TURN]).put('files/resumed.img');
    const just = m.session(); just.put('files/just.img'); fs.utimesSync(path.join(just.dir, 'events.jsonl'), hour / 1000, hour / 1000);
    const lost = m.session(); lost.put('files/lost.img'); fs.unlinkSync(path.join(lost.dir, 'events.jsonl'));

    await loses(m, [], {}); await loses(m, [], diskPruneSettings({ idle_agents: true, idle_simulators: true }));
    const p = await loses(m, [], {}, { dry_run: true });
    assert.match(buildSweepSummary(p), /With disk_prune.session_images on, it would also free 0\.0 GiB from 4 disk image\(s\)/);
    assert.equal(m.lines.filter((l) => /session_images on: would remove disk image/.test(l)).length, 4);
    assert.match(buildSweepSummary(await loses(m, [], ON, { dry_run: true })), /would free 0\.0 GiB from 4 disk image\(s\).*\n.*Only the disk images and Rust builds marked "would remove"/);

    for (const more of [{ attached: () => null }, { processes: () => null }, { openFresh: () => true }]) await loses(m, [], ON, {}, more);
    const r = await loses(m, gone, ON);
    assert.equal(r.freed, 4 * 4096); assert.ok(fs.existsSync(outside));
    assert.deepEqual(r.kept, { 'disk image: it is in a Git checkout': 1, 'disk image: another name for it would keep the space': 1, 'disk image: it changed within 6 h': 1, 'disk image: a process has it open': 1, 'disk image: a running process uses its session\'s folder': 3, 'disk image: its session has not finished, or did within that time': 4 });
  } finally { for (const k of kids) k.kill(); m.done(); }
});

test('a stage that uses up the whole run\'s time leaves the ones after it theirs, in a real run and in a preview', async (t) => {
  const m = mac(), real = Date.now, order = [];
  let spent = 0;
  t.mock.method(Date, 'now', () => real() + spent);
  const idle = () => ({ ...m.deps.idle(), processes: () => [], folders: () => { order.push('idle agents'); spent += 40 * 60000; return []; } });
  const simulators = { list: () => { order.push('simulators'); return [{ udid: 'U-1', name: 'made up', type: 'iPhone', state: 'Shutdown', used: 0, bytes: 1, dir: '/sims/U-1' }]; }, remove: () => true };
  const attached = () => { order.push('disk images'); return ''; };
  const how = [{ attached, openFresh: () => false }, { idle, simulators }];
  try {
    const old = m.session().put('files/old.img');
    const off = await loses(m, [], {}, { dry_run: true }, ...how);
    assert.deepEqual(off.with_session_images.removed.map((x) => x.dir), [old]);
    const first = order.splice(0);
    assert.ok(first.indexOf('idle agents') < first.indexOf('disk images'));
    assert.equal((await loses(m, [], ON, { dry_run: true }, ...how)).removed.length, 1);
    assert.equal(order.splice(0)[0], 'disk images', 'a preview does what is on first');
    const r = await loses(m, [old], diskPruneSettings({ idle_agents: true, idle_simulators: true, session_images: true }), {}, ...how);
    assert.deepEqual(r.removed.map((x) => x.dir), ['/sims/U-1', old]);
    assert.deepEqual([...new Set(order)], ['idle agents', 'simulators', 'disk images']);
  } finally { m.done(); }
});

test('an image another one is built on stays as long as that one does, in any session', async () => {
  const m = mac();
  try {
    const s = m.session(), busy = m.session(MID_TURN), at = (h) => Date.now() - h * HOUR;
    const base = s.put('files/base.img', 'raw', at(1)), mid = s.put('files/mid.qcow2', qcow2('base.img'), at(5)), top = busy.put('files/top.img', qcow2(mid));
    const alone = s.put('files/alone.qcow2', qcow2(), at(3)), chain = s.put('files/a.qcow2', qcow2(), at(2)), over = s.put('files/b.qcow2', qcow2('file:a.qcow2'), at(9));
    await loses(m, [alone, chain, over]);
    const odd = busy.put('files/odd.qcow2', qcow2('json:{"driver":"qcow2"}'));
    fs.rmSync(top); await loses(m, []); assert.equal(builtOn(odd), undefined);
    fs.rmSync(odd); await loses(m, [base, mid]);
  } finally { m.done(); }
});

test('a base named in another spelling, by a file with any name, or by a script at work in its session stays', async () => {
  const m = mac(), kids = [];
  try {
    const s = m.session(), busy = m.session(MID_TURN), base = s.put('files/base.img');
    const spelled = path.join(path.dirname(base), 'BASE.img'), same = fs.existsSync(spelled); // a Mac's disk takes either spelling
    const snap = busy.put('files/vm.snap1', qcow2(same ? spelled : base));
    await loses(m, []); fs.rmSync(snap);
    const apart = qcow2(); apart[79] = 4; const data = busy.put('files/apart', apart); // its data is in a file of its own
    await loses(m, []); fs.rmSync(data);
    fs.mkdirSync(path.join(s.dir, '.git')); await loses(m, []); fs.rmdirSync(path.join(s.dir, '.git'));
    kids.push(await holding('', [], path.join(s.dir, 'files')));
    assert.equal((await loses(m, [])).kept["disk image: a running process uses its session's folder"], 1);
    kids[0].kill(); await new Promise((ok) => kids[0].once('exit', ok));
    kids.push(await holding('', [`${path.basename(s.dir)}/files/loop.sh`], path.dirname(s.dir)));
    assert.equal((await loses(m, [])).kept["disk image: a running process uses its session's folder"], 1);
    kids[1].kill(); await new Promise((ok) => kids[1].once('exit', ok));
    busy.put('files/lonely.qcow2', qcow2('gone.img')); // its base is gone already, so it holds nothing
    await loses(m, [base]);
  } finally { for (const k of kids) k.kill(); m.done(); }
});

test('a protected folder, the end of the time, enough free space and a change at the last moment each keep an image', () => {
  const m = mac();
  try {
    const s = m.session(), file = s.put('files/old.img'), real = realDiskDeps({ home: m.home }).sessionImages, kept = [];
    const run = (more = {}, deps = {}) => sweepSessionImages({ deps: { ...real, attached: () => '', processes: () => [], openFresh: () => false, ...deps }, now: m.now, quiet: 6 * HOUR, held: () => false, keep: (w) => kept.push(w), out: () => {}, until: Infinity, ...more }).removed.length;
    assert.deepEqual([run({ held: () => true }), run({ until: 0 }), run({ late: () => true }), run({}, { openFresh: () => { fs.utimesSync(file, m.now / 1000, m.now / 1000); return false; } })], [0, 0, 0, 0]);
    assert.deepEqual(kept, ['it is under AgentBundles or a vault', 'there was no time left to list them', 'it changed within 6 h']);
    fs.utimesSync(file, 1, 1); assert.equal(run(), 1);
  } finally { m.done(); }
});

test('sessions that could not all be looked at lose nothing', { skip: process.getuid?.() === 0 && 'root reads every folder' }, async () => {
  const m = mac(), s = m.session(), other = m.session();
  try {
    s.put('files/old.img'); const shut = path.dirname(other.put('files/shut/x.img')); fs.chmodSync(shut, 0);
    const r = await m.sweep(); assert.deepEqual(r.removed, []); assert.ok(Object.keys(r.kept).some((k) => /^disk image: EACCES/.test(k)));
    assert.ok(m.lines.some((l) => l.includes(shut)));
    fs.chmodSync(shut, 0o755); const secret = other.put('files/shadow'); fs.chmodSync(secret, 0);
    assert.deepEqual((await m.sweep()).removed, []); assert.ok(m.lines.some((l) => l.includes(secret)));
    fs.unlinkSync(secret);
    assert.equal((await m.sweep()).removed.length, 2);
  } finally { m.done(); }
});

test('a real Mac: an attached disk image stays until it is detached', { skip: (process.platform !== 'darwin' || !process.env.REAL_BUILDS) && 'set REAL_BUILDS=1 on a Mac' }, async () => {
  const m = mac(), s = m.session(), img = path.join(s.dir, 'files', 'a & b.img'), hdiutil = (...a) => execFileSync('/usr/bin/hdiutil', a, { encoding: 'utf8' });
  let disk;
  try {
    fs.mkdirSync(path.dirname(img)); hdiutil('create', '-size', '5m', '-fs', 'APFS', '-volname', 'made-up', '-layout', 'NONE', path.join(m.home, 'x.dmg')); fs.renameSync(path.join(m.home, 'x.dmg'), img);
    const attached = hdiutil('attach', '-nobrowse', '-nomount', img); disk = attached.match(/\/dev\/disk\d+/)[0];
    const r = await loses(m, []); console.log(`attached as ${disk}:`, r.kept);
    await loses(m, [], ON, {}, { openFresh: () => false }); // hdiutil alone keeps it
    hdiutil('detach', disk); disk = null;
    await loses(m, [img]);
  } finally { if (disk) hdiutil('detach', disk, '-force'); m.done(); }
});
