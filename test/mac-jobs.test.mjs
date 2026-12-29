// What Housesitter asks a Mac to do (src/mac-jobs.mjs), with a made-up KVM and harmless commands.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { keepHands, once, runJob, serve, stopAll, tell } from '../src/mac-jobs.mjs';

const KVM = 'kvm-a.example.ts.net';
const job = (command, timeout_sec = 20) => ({ id: 'a'.repeat(32), command, timeout_sec });
const temp = (t) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-jobs-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };

test('a command runs in the home folder, and its code and the end of its words come back', async (t) => {
  const home = fs.realpathSync(temp(t));
  assert.deepEqual(await runJob(job('pwd; echo oops >&2; exit 3'), { home }), { id: 'a'.repeat(32), code: 3, timed_out: false, cut: false, stdout: `${home}\n`, stderr: 'oops\n' });
  const long = await runJob(job("printf 'x%.0s' $(seq 1 20000); printf '\\001the end'"), { home });
  assert.deepEqual([long.cut, long.stdout.endsWith('xthe end'), long.stdout.length <= 12000], [true, true, true]);
});

test('a command that takes too long ends with what it started, and one left running holds nothing up', async (t) => {
  const home = temp(t), pid = path.join(home, 'pid');
  const slow = await runJob(job(`sleep 60 & echo $! > ${pid}; wait`, 1), { home });
  assert.equal(slow.timed_out, true);
  await new Promise((r) => { setTimeout(r, 200); });
  assert.throws(() => process.kill(Number(fs.readFileSync(pid, 'utf8')), 0), 'what it started is gone');
  const from = Date.now(), wrote = path.join(home, 'wrote'), left = await runJob(job(`(sleep 3; echo more; echo more > ${wrote}) & echo started`), { home });
  assert.deepEqual([left.code, left.stdout], [0, 'started\n']);
  assert.ok(Date.now() - from < 2900);
  await new Promise((r) => { setTimeout(r, 4000); });
  assert.ok(fs.existsSync(wrote), 'and it can still write once nobody listens');
});

test('it does what the KVM gives it, and says how that ended until the KVM has heard', async () => {
  const sent = [], log = [];
  let down = 2;
  const fetchFn = async (url, req) => {
    const body = JSON.parse(req.body);
    sent.push([url, body]);
    if (body.take) return Response.json({ ok: true });
    if (!body.id) return Response.json({ job: job('echo hi') });
    return (down -= 1) >= 0 ? Response.json({ error: 'busy' }, { status: 503 }) : Response.json({ ok: true });
  };
  const { ended } = await once(KVM, { fetchFn, log: (l) => log.push(l), pause: 1 });
  assert.equal(await ended, true);
  assert.deepEqual(sent.map(([url]) => url), Array(5).fill(`https://${KVM}:8443/api/jobs`));
  assert.equal(sent.at(-1)[1].stdout, 'hi\n');
  assert.match(log.join('\n'), /asked for a{32}: "echo hi"\n.* ended with 0/);
  assert.equal(await once(KVM, { fetchFn: async () => Response.json({ job: null }) }), null);
  const late = async (_, req) => (JSON.parse(req.body).take ? Response.json({}, { status: 404 }) : Response.json({ job: job('echo hi') }));
  assert.equal(await once(KVM, { fetchFn: late, run: () => assert.fail('ran') }), null, 'one that was taken back meanwhile never runs');
  const broken = await once(KVM, { fetchFn, run: async () => { throw new Error('no more processes'); }, pause: 1 });
  assert.deepEqual([await broken.ended, sent.at(-1)[1].code, sent.at(-1)[1].stderr], [true, 127, 'no more processes']);
  assert.equal(await tell(KVM, { id: 'x' }, { fetchFn: async () => Response.json({}, { status: 404 }), pause: 1 }), false, 'one the KVM no longer knows is not said for ever');
});

test('only KVMs with the tag are asked, and a long job never keeps the next from starting', async () => {
  const asked = new Set(), Peer = { a: { DNSName: `${KVM}.`, Tags: ['tag:kvm'] }, b: { DNSName: 'phone.example.ts.net.' } };
  let given = 0;
  const net = () => ({ status: { Peer }, fetchFn: async (url, req) => {
    asked.add(url);
    const { id, take } = JSON.parse(req.body);
    if (id || take) return Response.json({ ok: true });
    if (given < 2) { given += 1; return Response.json({ job: job('sleep 0.8') }); }
    return Response.json({ error: 'no such page' }, { status: 404 });
  } });
  const from = Date.now(), log = [];
  await serve({ net, log: (l) => log.push([Date.now() - from, l]), every: 2500, rest: 1200, turns: 1 });
  assert.equal(given, 2);
  assert.deepEqual([...asked], [`https://${KVM}:8443/api/jobs`]);
  assert.ok(log[1][0] < 800 && /asked for/.test(log[1][1]), 'the second began while the first ran');
});

test('a picture the command made comes back, and one it did not make is said', async (t) => {
  const home = temp(t);
  assert.equal((await runJob({ ...job('printf jpeg > look.jpg'), picture: 'look.jpg' }, { home })).picture, Buffer.from('jpeg').toString('base64'));
  assert.match((await runJob({ ...job('true'), picture: 'none.jpg' }, { home })).stderr, /the picture could not be sent/);
});

test('switched off or restarted, it stops what runs and says so', async (t) => {
  const home = temp(t), going = runJob(job('touch began; sleep 60', 60), { home });
  while (!fs.existsSync(path.join(home, 'began'))) await new Promise((r) => { setTimeout(r, 50); });
  assert.equal(stopAll(), 1);
  const { code, timed_out: late, stderr } = await going;
  assert.deepEqual([code, late], [137, false]);
  assert.match(stderr, /restarted or switched off on this Mac/);
});

test('the job is added once, and one that is off on purpose stays off', async (t) => {
  const plist = path.join(temp(t), 'x.plist'), calls = [];
  const install = async (j) => { calls.push(!!j.dry); if (!j.dry) fs.writeFileSync(plist, 'text'); return { ok: true, plist, text: 'text' }; };
  await keepHands({ node: 'n', program: 'p', install, loaded: async () => true });
  await keepHands({ node: 'n', program: 'p', install, loaded: async () => true });
  assert.deepEqual(calls, [true, false, true]);
  assert.deepEqual(await keepHands({ node: 'n', program: 'p', install: async () => ({ ok: true, held: true }) }), { ok: true, held: true });
});
