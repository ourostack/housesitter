// What Housesitter asks a Mac to do (src/mac-jobs.mjs), with a made-up KVM and harmless commands.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { keepHands, once, runJob, serve, tellEnd } from '../src/mac-jobs.mjs';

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
  const from = Date.now(), left = await runJob(job('sleep 5 & echo started'), { home });
  assert.deepEqual([left.code, left.stdout], [0, 'started\n']);
  assert.ok(Date.now() - from < 4500);
});

test('it does what the KVM gives it, and says how that ended until the KVM has heard', async () => {
  const sent = [], log = [];
  let down = 2;
  const fetchFn = async (url, req) => {
    const body = JSON.parse(req.body);
    sent.push([url, body]);
    if (!body.id) return Response.json({ job: job('echo hi') });
    return (down -= 1) >= 0 ? Response.json({ error: 'busy' }, { status: 503 }) : Response.json({ ok: true });
  };
  const { ended } = await once(KVM, { fetchFn, log: (l) => log.push(l), pause: 1 });
  assert.equal(await ended, true);
  assert.deepEqual(sent.map(([url]) => url), Array(4).fill(`https://${KVM}:8443/api/jobs`));
  assert.equal(sent.at(-1)[1].stdout, 'hi\n');
  assert.match(log.join('\n'), /asked for a{32}: "echo hi"\n.* ended with 0/);
  assert.equal(await once(KVM, { fetchFn: async () => Response.json({ job: null }) }), null);
  assert.equal(await tellEnd(KVM, { id: 'x' }, { fetchFn: async () => Response.json({}, { status: 404 }), pause: 1 }), false, 'one the KVM no longer knows is not said for ever');
});

test('only KVMs with the tag are asked, and a long job never keeps the next from starting', async () => {
  const asked = new Set(), Peer = { a: { DNSName: `${KVM}.`, Tags: ['tag:kvm'] }, b: { DNSName: 'phone.example.ts.net.' } };
  let given = 0;
  const net = () => ({ status: { Peer }, fetchFn: async (url, req) => {
    asked.add(url);
    if (JSON.parse(req.body).id) return Response.json({ ok: true });
    if (given < 2) { given += 1; return Response.json({ job: job('sleep 1') }); }
    return Response.json({ error: 'no such page' }, { status: 404 });
  } });
  const from = Date.now(), log = [];
  await serve({ net, log: (l) => log.push([Date.now() - from, l]), every: 600, rest: 100000, turns: 1 });
  assert.equal(given, 2);
  assert.deepEqual([...asked], [`https://${KVM}:8443/api/jobs`]);
  assert.ok(log[1][0] < 600 && /asked for/.test(log[1][1]), 'the second began while the first ran');
});

test('the job is added once, and one that is off on purpose stays off', async (t) => {
  const plist = path.join(temp(t), 'x.plist'), calls = [];
  const install = async (j) => { calls.push(!!j.dry); if (!j.dry) fs.writeFileSync(plist, 'text'); return { ok: true, plist, text: 'text' }; };
  await keepHands({ node: 'n', program: 'p', install, loaded: async () => true });
  await keepHands({ node: 'n', program: 'p', install, loaded: async () => true });
  assert.deepEqual(calls, [true, false, true]);
  assert.deepEqual(await keepHands({ node: 'n', program: 'p', install: async () => ({ ok: true, held: true }) }), { ok: true, held: true });
});
