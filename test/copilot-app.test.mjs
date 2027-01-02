// housesitter restart-copilot: the whole sequence against a pretend Mac (a process table, a Quit menu) and a pretend
// Copilot app (a state folder and a local WebSocket), so the real socket, database and history code runs.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { send } from '@ouro.bot/shepherd';
import { afterStart, beforeQuit } from '../src/queued-sends.mjs';
import { appRestores, liveSessions, cancelRun, clearDeadScratch, configPath, detach, family, findMain, installKeeper, KEEPER_LABEL, parsePs, plan, quitItem, readState, realDeps, render, renderState, lastReply, readSkipConfig, recheckAfter, recheckText, restart, resumeOnly, windowFromLs, runInProgress, stopped, settleVerdict, watch, settleText } from '../src/copilot-app.mjs';
import { DONE, FINISHED, MID_TURN, haveSqlite, makeHome, startApp } from './fake_app.mjs';

const skip = typeof WebSocket !== 'function';
const BUNDLE = '/Applications/Fake Copilot.app';
const ev = (type, data = {}, at = Date.now()) => JSON.stringify({ type, data, timestamp: new Date(at).toISOString() });
const A = 'aaaaaaaa-0000-4000-8000-000000000001', B = 'bbbbbbbb-0000-4000-8000-000000000002', C = 'cccccccc-0000-4000-8000-000000000003', D = 'dddddddd-0000-4000-8000-000000000004';

test('lastReply, recheckAfter and settleVerdict: ready, defer (with its lanes), idle, stalled and out of time are told apart', () => {
  const t0 = 1_000_000;
  const msg = (text, at) => ev('assistant.message', { content: text }, at);
  assert.deepEqual(lastReply([msg('Pushed.\nREADY-TO-RESTART', t0 + 5)], t0), { kind: 'ready', at: t0 + 5 });
  assert.equal(lastReply([msg('`READY-TO-RESTART`.', t0 + 5)], t0).kind, 'ready', 'markdown around the line does not matter');
  assert.equal(lastReply([msg('I will say READY-TO-RESTART when done', t0 + 5)], t0), null, 'only a line of its own counts');
  assert.equal(lastReply([msg('READY-TO-RESTART', t0 - 5)], t0), null, 'a message from before the ask does not count');
  assert.deepEqual(lastReply([msg('Two lanes are mid-run.\nDEFER: 3 lanes running, about 45 min', t0 + 5)], t0), { kind: 'defer', at: t0 + 5, lanes: 3, minutes: 45 });
  assert.deepEqual(lastReply([msg('**DEFER: 1 lane running**', t0 + 5)], t0), { kind: 'defer', at: t0 + 5, lanes: 1, minutes: null }, 'the estimate is optional');
  assert.equal(lastReply([msg('DEFER: 3 lanes running, about 45 min', t0 + 5), msg('READY-TO-RESTART', t0 + 9)], t0).kind, 'ready', 'the latest answer counts');
  assert.equal(lastReply([msg('READY-TO-RESTART', t0 + 5), msg('DEFER: 2 lanes running, about 5 min', t0 + 9)], t0).kind, 'defer');
  const t = { recheckMin: 120000, recheckMax: 1200000 };
  assert.deepEqual([{ minutes: 1 }, { minutes: 10 }, { minutes: 90 }, { minutes: null }].map((r) => recheckAfter(r, t)), [120000, 600000, 1200000, 600000], 'its own estimate, kept between the bounds');
  const v = (o) => settleVerdict({ state: 'busy', lines: [], mtime: t0, askedAt: t0, firstAskedAt: t0, now: t0, settle: 90000, settleMax: 600000, ...o }).outcome;
  assert.equal(v({ state: 'idle' }), 'idle');
  assert.equal(v({ lines: [msg('READY-TO-RESTART', t0 + 1)] }), 'ready');
  assert.equal(v({ state: 'busy', lines: [ev('assistant.message', { content: 'Checkpointed.\nREADY-TO-RESTART', toolRequests: [{ toolCallId: 'tc1', name: 'bash' }] }, t0 + 1)] }), 'ready', 'a session that emits READY-TO-RESTART mid-turn and keeps working is ready without going idle');
  assert.equal(v({ now: t0 + 89000 }), null, 'still inside the quiet window');
  assert.equal(v({ now: t0 + 91000 }), 'stalled');
  assert.equal(v({ now: t0 + 300000, mtime: t0 + 250000 }), null, 'a step 50 s ago: it is making progress, so it keeps its time');
  assert.equal(v({ now: t0 + 600000, mtime: t0 + 599000 }), 'capped', 'progress buys time, but not past the ceiling');
  const deferred = [msg('DEFER: 2 lanes running, about 30 min', t0 + 1)];
  assert.equal(v({ lines: deferred, state: 'idle', now: t0 + 300000 }), null, 'a session that deferred is waited for even when its turn ended');
  assert.equal(v({ lines: deferred, now: t0 + 599000, deferred: true }), null, 'and is never cut off as quiet');
  assert.equal(v({ lines: deferred, now: t0 + 600000 }), 'capped', 'until the ceiling');
  assert.equal(v({ state: 'busy', mtime: t0, now: t0 + 500000, deferred: true }), null, 'a deferring session with no answer yet to the recheck is not cut off as quiet');
  assert.equal(v({ state: 'idle', askedAt: t0 + 100, now: t0 + 200 }), null, 'asked again and idle: it has not taken a turn yet, so it has not answered');
  assert.equal(v({ state: 'idle', askedAt: t0 + 100, now: t0 + 200, lines: [ev('assistant.turn_start', {}, t0 + 150)] }), 'idle', 'it took a turn and ended it without an answer');
});

test('findMain and family: the app, what it started and anything run from its bundle, not strangers', () => {
  const ps = parsePs(` 100 1 ${BUNDLE}/Contents/MacOS/fake\n 101 100 runtime --server\n 102 101 mcp\n 103 1 ${BUNDLE}/Contents/Resources/helper\n 104 1 other\n 105 100 ${BUNDLE}/Contents/MacOS/fake-child`);
  assert.equal(findMain(ps, BUNDLE).pid, 100);
  assert.deepEqual(family(ps, 100, BUNDLE), [100, 101, 102, 103, 105]);
});

test('findMain: the app itself, not a helper in the same folder that has a lower pid', () => {
  const ps = parsePs(` 41409 95046 ${BUNDLE}/Contents/MacOS/git-credential-copilot --internal-git-lifetime-watchdog /x\n 95046 1 ${BUNDLE}/Contents/MacOS/github --restart-handoff-token=t\n 95100 95046 runtime`);
  assert.equal(findMain(ps, BUNDLE).pid, 95046, 'a helper that is the child of an app process is not the app');
  const orphan = parsePs(` 41409 1 ${BUNDLE}/Contents/MacOS/git-credential-copilot --watch\n 95046 1 ${BUNDLE}/Contents/MacOS/github`);
  assert.equal(findMain(orphan, BUNDLE, 'github').pid, 95046, 'the bundle\'s own executable wins when it is known');
});

test('quitItem finds the Quit entry in a hackamore ls reply', () => {
  const ls = { actions: [{ name: 'menu', input: { properties: { item: { enum: ['App > Hide App', 'App > Quit Fake', 'File > Close'] } } } }] };
  assert.equal(quitItem(ls), 'App > Quit Fake');
  assert.equal(quitItem({ actions: [] }), null);
});

test('messages say when, why and what to do without telling active sessions to stop and wait idle', () => {
  const at = new Date(2026, 10, 14, 13, 5).getTime();
  const m = settleText({ by: at, stallSec: 600, why: 'a plugin update (desk 3.2.154 → 3.2.167)' });
  assert.match(m, /restarts for a plugin update \(desk 3\.2\.154 → 3\.2\.167\), as soon as every working session is ready and no later than about 13:05\./);
  assert.match(m, /Keep working normally; do not stop, drop background watches, or sit idle waiting for other sessions\./);
  assert.match(m, /a line of its own that is exactly READY-TO-RESTART in a message and keep going/);
  assert.match(m, /put instead a line of its own, DEFER: <n> lanes running, about <m> min, and keep working; the restart waits for you and asks again when your estimate is up\./);
  assert.match(m, /goes 10 minutes without a step is not waited for/);
  assert.doesNotMatch(m, /start nothing long/i);
  assert.doesNotMatch(m, /end your turn with/i);
  const rc = recheckText({ by: at, why: null });
  assert.match(rc, /^Recheck for the restart: have you saved a checkpoint yet\?.*READY-TO-RESTART or DEFER.*keep working normally.*do not sit idle waiting.*about 13:05/);
  assert.doesNotMatch(rc, /start nothing long|end your turn/i);
});

// A pretend Mac around a pretend app.
async function world({ sessions, appOpts = {}, quit = 'menu', person = 0, stubborn = false, noQuitItem = false, systemSql = false } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-restart-'));
  makeHome(home, sessions);
  const app = await startApp(home, appOpts);
  const w = { home, app, procs: [{ pid: 100, ppid: 1, command: `${BUNDLE}/Contents/MacOS/fake` }, { pid: 101, ppid: 100, command: 'runtime --server' }], hk: [], whys: [], kills: [], opens: 0, personLeft: person };
  // Everything the deps write (resumed.json, resume-only.json) and read (the skip list) lives in this folder, never in the real ones.
  const real = realDeps({ copilotHome: home, home: path.join(home, 'user-home'), state: path.join(home, 'state'), config: path.join(home, 'restart-copilot.json') });
  w.deps = {
    ...real,
    sql: systemSql ? real.sql : app.sql,
    hackamore: ['hackamore'],
    keepOpen: () => false,
    windowOpen: async () => true,
    appDir: () => BUNDLE,
    appExe: async () => 'fake',
    selfPid: 999,
    ps: async () => w.procs,
    startedAt: async () => w.startedAt,
    sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 20))),
    hk: async (argv) => {
      w.hk.push(argv.slice(0, 2).join(' '));
      if (argv[0] === 'ls') return { code: 0, json: noQuitItem ? { actions: [] } : { actions: [{ name: 'menu', input: { properties: { item: { enum: ['App > Quit Fake'] } } } }] } };
      if (argv[0] === 'do') { const i = argv.indexOf('--why'); if (i < 0 || !argv[i + 1]) return { code: 1, json: { code: 'why-needed', problem: 'hackamore: do: other people will see this as the person\'s, so it needs --why' } }; w.whys.push(argv[i + 1]); }
      if (w.personLeft-- > 0) return { code: 2, json: { code: 'person-active', problem: 'someone is using this Mac' } };
      if (!stubborn) w.procs = [];
      return { code: 0, json: {} };
    },
    kill: (pid, sig) => { w.kills.push([pid, sig]); w.procs = w.procs.filter((p) => p.pid !== pid); return true; },
    open: async () => { w.opens++; w.startedAt = Date.now(); w.procs = [{ pid: 200, ppid: 1, command: `${BUNDLE}/Contents/MacOS/fake` }]; return { code: 0, stderr: '' }; },
  };
  w.state = path.join(home, 'state');
  w.opts = { app: 'Fake Copilot', resume: true, why: 'a Desk runtime upgrade', t: { settle: 200, grace: 0, quit: 400, up: 2000, delivery: 3000, retry: 400, tries: 2 } };
  w.done = () => app.close();
  return w;
}

const sessions = () => [
  { id: A, title: 'busy a', mode: 'autopilot', running: true, events: MID_TURN },
  { id: B, title: 'idle b', events: DONE },
  { id: C, title: 'busy c', mode: 'interactive', events: MID_TURN },
  { id: D, title: 'old crash', interrupted: true, events: DONE },
];

// Seed genuine Shepherd receipts with an in-memory acknowledgement. No connection, queue or delivery.
async function queuedWorld(t, seed = true) {
  const w = await world({ sessions: [sessions()[0]], appOpts: { react: (_, __, append) => append('assistant.message', { content: 'READY-TO-RESTART' }) } });
  t.after(w.done);
  w.startedAt = Date.now() - 600000;
  w.opts.resume = false;
  w.sends = [];
  const exchange = async ([m]) => {
    if (m?.type === 'list_workspaces') return [{ type: 'workspace_list', workspaces: [] }, { type: 'general_chat_sessions_list', sessions: [A, B, C].map((id) => ({ id, isRunning: true })) }];
    if (m?.type === 'send_message' && m.delivery_mode === 'enqueue') {
      w.sends.push(m);
      return [{ type: 'session_message_queued', session_id: m.session_id, request_id: m.request_id }];
    }
    return [];
  };
  w.seed = async (key, id = A) => {
    const sent = await send({ ...w.deps, exchange, copilotHome: w.home, state: w.deps.shepherdState },
      { session_id: id, message: 'private queued work', delivery_mode: 'enqueue', as_user: true, idempotency_key: key });
    assert.equal(sent.status, 'queued');
    return sent.request_id;
  };
  if (seed) w.id = await w.seed('original');
  w.arrive = (m = w.sends[0], request_id = m.request_id) =>
    fs.appendFileSync(w.deps.historyPath(A), ev('user.message', { request_id, content: m.prompt }) + '\n');
  return w;
}

test('a new session during settling is covered without expanding the resume set or ignoring skips', { skip }, async (t) => {
  const w = await queuedWorld(t, false);
  const sleep = w.deps.sleep;
  let late, skipped;
  w.deps.sleep = async (ms) => {
    if (!late) {
      makeHome(w.home, sessions().slice(0, 3));
      late = await w.seed('late', C);
      skipped = await w.seed('skip', B);
    }
    await sleep(ms);
  };
  const r = await restart({ ...w.opts, resume: true, skip: [B.slice(0, 8)] }, w.deps);
  assert.deepEqual(r.queued_sends.requests.map((x) => x.request_id), [late]);
  assert.ok(!JSON.stringify(readState(w.state)).includes(skipped));
  assert.deepEqual(r.resume.map((x) => x.id), [A]);
  assert.ok(w.app.received.every((m) => m.id === A));
});

test('a damaged saved projection cannot supply requests or receipts for a planned takeover', { skip }, async (t) => {
  const w = await queuedWorld(t);
  const run = {}, log = [];
  w.deps.windowOpen = async () => { throw new Error('runner stopped'); };
  await assert.rejects(restart(w.opts, w.deps, () => {}, run), /runner stopped/);
  await stopped({ sig: 'SIGTERM', run, deps: w.deps });
  const st = w.deps.restartState();
  const request = st.queued_sends.requests[0];
  for (const changes of [
    { requests: [null] },
    { requests: [{ ...request, after: 'received' }], after: { scan: 'complete', reasons: [] } },
    { before: { scan: 'partial', reasons: 'private canary' } },
    { from: 'another generation', requests: [{ ...request, request_id: 'private canary' }] },
  ]) {
    w.deps.status({ ...st, queued_sends: { ...st.queued_sends, ...changes } });
    const saved = readState(w.state);
    assert.doesNotMatch(renderState(saved) + JSON.stringify(saved), /confirmed received|private canary|"after":"received"/);
  }
  w.deps.windowOpen = async () => true;
  const inspect = t.mock.method(w.deps, 'inspectRetainedDeliveries');
  const r = await resumeOnly(w.opts, w.deps, (m) => log.push(m));
  assert.deepEqual(inspect.mock.calls.map((c) => c.arguments[0].previous), [st.intent.deliveries.previous]);
  assert.deepEqual(r.queued_sends.requests, [{ ...request, after: 'not_observed' }]);
  assert.doesNotMatch(JSON.stringify([r, readState(w.state), log]), /private canary|confirmed received/);
  const done = w.deps.restartState();
  done.queued_sends.after = { scan: 'partial', reasons: [null, 'private canary'], at: '2000-01-01T00:00:00.000Z' };
  done.queued_sends.requests[0].after = 'received';
  done.queued_sends.requests[0].text = 'private canary';
  w.deps.status(done);
  const final = readState(w.state);
  assert.doesNotMatch(renderState(final) + JSON.stringify(final), /confirmed received|private canary|"after":"received"/);
});

async function stopAfterRecheck(t, arrived) {
  const w = await queuedWorld(t);
  const open = w.deps.open, sleep = w.deps.sleep, run = {};
  if (arrived) w.deps.open = async () => { w.arrive(); return open(); };
  let during;
  w.deps.sleep = async (ms) => {
    if (w.opens && ms === w.opts.t.grace) {
      during = readState(w.state);
      await stopped({ sig: 'SIGTERM', run, deps: w.deps });
      throw new Error('runner stopped');
    }
    await sleep(ms);
  };
  await assert.rejects(restart({ ...w.opts, resume: true }, w.deps, () => {}, run), /runner stopped/);
  w.deps.sleep = sleep;
  return { w, during, stoppedState: w.deps.restartState() };
}

test('a confirmed recheck stays visible during resume and after a stop without trusting the display cache', { skip }, async (t) => {
  const { w, during, stoppedState } = await stopAfterRecheck(t, true);
  stoppedState.queued_sends.requests = [{ session_id: B, request_id: C, after: 'received' }];
  w.deps.status(stoppedState);
  const cancelled = readState(w.state);
  assert.deepEqual([during.state, cancelled.state], ['running', 'failed']);
  for (const s of [during, cancelled]) {
    assert.deepEqual(s.queued_sends.requests.map((r) => [r.request_id, r.after]), [[w.id, 'received']]);
    assert.match(renderState(s), /confirmed received on recheck.*--status --json/s);
  }
  const changed = structuredClone(stoppedState);
  changed.intent.deliveries.recheck.result.rows[0].stamp = 'different-record';
  w.deps.status(changed);
  assert.doesNotMatch(renderState(readState(w.state)), /confirmed received/);
  stoppedState.intent.to = 'another-generation';
  w.deps.status(stoppedState);
  assert.doesNotMatch(renderState(readState(w.state)), /confirmed received/);
});

test('a takeover of the same app preserves a completed recheck even when the reader now fails', { skip }, async (t) => {
  const { w } = await stopAfterRecheck(t, true);
  const inspect = t.mock.method(w.deps, 'inspectRetainedDeliveries', async () => { throw new Error('reader down'); });
  const report = await resumeOnly(w.opts, w.deps);
  assert.equal(report.queued_sends.requests[0].after, 'received');
  assert.equal(inspect.mock.callCount(), 0);
  assert.match(renderState(readState(w.state)), /confirmed received/);
});

test('changing history alone cannot turn a missing arrival into a confirmed one', { skip }, async (t) => {
  const { w, stoppedState } = await stopAfterRecheck(t, false);
  const row = stoppedState.intent.deliveries.recheck.result.rows[0];
  assert.equal(row.history, 'not_observed');
  row.history = 'received';
  w.deps.status(stoppedState);
  assert.doesNotMatch(renderState(readState(w.state)), /confirmed received/);
  const report = await resumeOnly(w.opts, w.deps);
  assert.equal(report.queued_sends.requests[0].after, 'not_observed');
});

test('same-body keys confirm independently in either order, excluding an older original', { skip }, async (t) => {
  for (const older of [false, true]) for (const first of [0, 1]) {
    const w = await queuedWorld(t, false);
    w.deps.now = () => Date.now() - 45 * 60000;
    const original = await w.seed('original');
    w.deps.now = Date.now;
    const replacement = await w.seed('replacement');
    assert.notEqual(original, replacement);
    const { previous, status } = await beforeQuit(w.deps, older ? w.startedAt : Date.now() - 3600000, []);
    const expected = older ? [replacement] : [original, replacement];
    const seen = new Set();
    for (const i of [first, 1 - first]) {
      w.arrive(w.sends[i]);
      seen.add(w.sends[i].request_id);
      const { requests } = await afterStart(w.deps, previous, status);
      assert.deepEqual(requests.map((r) => r.request_id).sort(), expected.sort());
      for (const r of requests) assert.equal(r.after, seen.has(r.request_id) ? 'received' : 'not_observed');
    }
  }
});

test('a damaged send timestamp keeps the known request and marks the handoff incomplete', { skip }, async (t) => {
  const w = await queuedWorld(t), run = {};
  w.deps.windowOpen = async () => { throw new Error('runner stopped'); };
  await assert.rejects(restart(w.opts, w.deps, () => {}, run), /runner stopped/);
  await stopped({ sig: 'SIGTERM', run, deps: w.deps });
  const st = w.deps.restartState();
  st.intent.deliveries.previous.rows[0].sent_at = 'private damaged time';
  w.deps.status(st);
  const before = readState(w.state);
  w.deps.windowOpen = async () => true;
  await resumeOnly(w.opts, w.deps);
  for (const saved of [before, readState(w.state)]) {
    assert.equal(saved.queued_sends.before.scan, 'partial');
    assert.ok(renderState(saved).includes(w.id));
    assert.doesNotMatch(renderState(saved) + JSON.stringify(saved), /No unconfirmed|private damaged time/);
  }
});

test('restart --status names an unconfirmed send without claiming to know the queue', { skip }, async (t) => {
  const w = await queuedWorld(t);
  const hk = w.deps.hk, log = [];
  let atQuit;
  w.deps.hk = async (args) => {
    if (args[0] === 'do') atQuit = readState(w.state);
    return hk(args);
  };
  const report = await restart(w.opts, w.deps, (line) => log.push(line));
  w.deps.lastWrite(report);
  const status = readState(w.state);
  assert.equal(status.state, 'done');
  assert.match(renderState(status), /^restart-copilot DONE; delivery unconfirmed\n/);
  assert.match(renderState(status), /1 unconfirmed before quit.*1 still unconfirmed/);
  assert.match(renderState(status), /Queue unavailable; total waiting unknown/);
  assert.equal(status.queued_sends.outstandingTotal, null);
  assert.ok(renderState(status).includes(`shepherd messages ${A} --request-id ${w.id}`));
  assert.match(renderState(status), /Do not resend/);
  assert.ok(renderState(atQuit).includes(w.id));
  assert.deepEqual(status.queued_sends.requests, [{ session_id: A, request_id: w.id, delivery_state: 'accepted', before: 'not_observed', after: 'not_observed' }]);
  assert.deepEqual(status.queued_sends, report.queued_sends);
  assert.doesNotMatch(JSON.stringify([report, status, atQuit, log]), /private queued work|setStamp|session-state/);
  assert.equal(w.sends.length, 1);
  assert.equal(w.app.received.length, 1, 'only the checkpoint request');
  w.deps.status({ state: 'failed', started: new Date(Date.parse(status.started) + 1000).toISOString() });
  assert.ok(!JSON.stringify(readState(w.state)).includes(w.id), 'a new run cannot inherit old requests');
});

test('a queued message arriving on either side of the restart is confirmed once, never replayed', { skip }, async (t) => {
  for (const when of ['at quit', 'on open']) {
    const w = await queuedWorld(t);
    const hk = w.deps.hk, open = w.deps.open;
    w.deps.hk = async (args) => {
      if (args[0] === 'do' && when === 'at quit') w.arrive();
      return hk(args);
    };
    w.deps.open = async () => {
      const result = await open();
      if (when === 'on open') w.arrive();
      return result;
    };
    const report = await restart(w.opts, w.deps);
    assert.deepEqual(report.queued_sends.requests, [{ session_id: A, request_id: w.id, delivery_state: 'accepted', before: 'not_observed', after: 'received' }]);
    assert.match(renderState(readState(w.state)), /1 unconfirmed before quit.*1 confirmed received on recheck/);
    assert.equal((await resumeOnly(w.opts, w.deps)).skipped, 'already resumed');
    assert.equal(w.sends.length, 1);
    assert.equal(w.deps.history(A).lines.filter((l) => l.includes('private queued work')).length, 1);
  }
});

test('a planned takeover checks the saved request, not another arrival with identical text', { skip }, async (t) => {
  const w = await queuedWorld(t);
  const run = {};
  w.deps.windowOpen = async () => { throw new Error('runner stopped'); };
  await assert.rejects(restart(w.opts, w.deps, () => {}, run), /runner stopped/);
  await stopped({ sig: 'SIGTERM', run, deps: w.deps });
  assert.ok(renderState(readState(w.state)).includes(w.id));
  w.arrive(w.sends[0], B);
  w.deps.windowOpen = async () => true;
  const report = await resumeOnly(w.opts, w.deps);
  assert.deepEqual(report.queued_sends.requests, [{ session_id: A, request_id: w.id, delivery_state: 'accepted', before: 'not_observed', after: 'ambiguous' }]);
  assert.equal((await resumeOnly(w.opts, w.deps)).skipped, 'already resumed');
  assert.match(renderState(readState(w.state)), /ambiguous evidence/);
  assert.equal(w.sends.length, 1);
  assert.equal(w.app.received.length, 1);
});

test('a new key and the same text cannot confirm the original request or expand the recheck', { skip }, async (t) => {
  const w = await queuedWorld(t);
  for (let i = 1; i < 27; i++) await w.seed(`send-${i}`);
  for (const m of w.sends.slice(0, 22)) w.arrive(m);
  const open = w.deps.open;
  w.deps.open = async () => {
    for (const key of ['replacement-one', 'replacement-two']) {
      await w.seed(key);
      w.arrive(w.sends.at(-1));
    }
    return open();
  };
  const report = await restart(w.opts, w.deps);
  const remaining = report.queued_sends.requests;
  assert.deepEqual(remaining.map((r) => r.request_id).sort(), w.sends.slice(22, 27).map((m) => m.request_id).sort());
  assert.ok(remaining.every((r) => r.after === 'not_observed'));
  assert.equal(w.app.received.length, 1, 'only the checkpoint request');
  assert.match(renderState(readState(w.state)), /5 unconfirmed before quit, 5 still unconfirmed/);
});

test('the retained check follows settling and rechecks after socket readiness, before the ordinary resume', { skip }, async (t) => {
  const w = await queuedWorld(t);
  const inspect = w.deps.inspectRetainedDeliveries, order = [];
  let previous, rechecked;
  w.deps.inspectRetainedDeliveries = async (opts) => {
    order.push(opts.previous ? 'recheck' : 'discover');
    if (opts.previous) {
      rechecked = opts.previous;
      return inspect(opts);
    }
    previous = await inspect(opts);
    return previous;
  };
  const report = await restart({ ...w.opts, resume: true }, w.deps, (line) => {
    if (line.startsWith('settle ended')) order.push('settled');
    if (line === 'socket answering') order.push('ready');
  });
  assert.deepEqual(order, ['settled', 'discover', 'ready', 'recheck']);
  assert.deepEqual(rechecked, previous);
  assert.equal(report.resume[0].outcome, 'resumed');
  assert.equal(w.app.received.length, 2, 'one checkpoint, one ordinary resume');
  assert.match(w.app.received[1].prompt, /restarted at/);
  assert.equal(report.queued_sends.requests[0].after, 'not_observed');
});

test('a missing history on recheck leaves partial evidence, not zero outstanding or a confirmed arrival', { skip }, async (t) => {
  const w = await queuedWorld(t);
  const open = w.deps.open;
  w.deps.open = async () => {
    const file = w.deps.historyPath(A);
    fs.renameSync(file, `${file}.old`);
    return open();
  };
  const result = await restart(w.opts, w.deps);
  assert.equal(result.queued_sends.after.scan, 'partial');
  assert.equal(result.queued_sends.requests[0].after, 'unavailable');
  assert.equal(result.queued_sends.outstandingTotal, null);
  const text = renderState(readState(w.state));
  assert.match(text, /history unavailable/);
  assert.ok(text.includes(w.id));
  assert.doesNotMatch(text, /0 waiting|0 unresolved|0 unconfirmed|confirmed received/);
});

test('a missing or stale planned snapshot never triggers discovery on the replacement app', { skip }, async (t) => {
  for (const missing of [true, false]) {
    const w = await queuedWorld(t);
    const run = {};
    w.deps.windowOpen = async () => { throw new Error('runner stopped'); };
    await assert.rejects(restart(w.opts, w.deps, () => {}, run), /runner stopped/);
    await stopped({ sig: 'SIGTERM', run, deps: w.deps });
    const st = w.deps.restartState();
    if (missing) delete st.intent.deliveries;
    else st.intent.deliveries.from = 'different-generation';
    w.deps.status(st);
    w.deps.windowOpen = async () => true;
    const inspect = t.mock.method(w.deps, 'inspectRetainedDeliveries');
    const result = await resumeOnly(w.opts, w.deps);
    assert.ok(result.ok);
    assert.equal(inspect.mock.callCount(), 0);
    assert.match(renderState(readState(w.state)), /no matching pre-quit snapshot/);
    assert.equal(result.queued_sends.outstandingTotal, null);
  }
});

test('timeout and pending cleanup are visible without claiming an empty queue or delaying for another discovery', { skip }, async (t) => {
  const w = await queuedWorld(t);
  const calls = [];
  w.deps.inspectRetainedDeliveries = async (opts) => {
    calls.push(opts);
    return { scan: 'unavailable', rows: [], reasons: opts.previous ? ['reader-busy'] : ['deadline', 'cleanup-pending'] };
  };
  const result = await restart(w.opts, w.deps);
  assert.ok(result.ok);
  assert.deepEqual(calls.map((c) => [c.timeoutMs, Boolean(c.previous)]), [[2000, false], [2000, true]]);
  const text = renderState(readState(w.state));
  assert.match(text, /timed out, reader cleanup pending/);
  assert.match(text, /reader still busy/);
  assert.doesNotMatch(text, /0 waiting|0 unresolved|0 unconfirmed|No unconfirmed/);
});

test('both quit paths recheck the app start time after the retained inspection', { skip }, async (t) => {
  for (const sigterm of [false, true]) {
    const w = await queuedWorld(t);
    const inspect = w.deps.inspectRetainedDeliveries;
    w.deps.inspectRetainedDeliveries = async (opts) => {
      const result = await inspect(opts);
      w.startedAt++;
      return result;
    };
    const result = await restart({ ...w.opts, sigterm }, w.deps);
    assert.equal(result.failed.stage, 'quit');
    assert.equal(w.opens, 0);
    assert.deepEqual(w.kills, []);
    assert.ok(!w.hk.includes('do menu'));
    assert.equal(w.deps.restartState().intent, undefined);
  }
});

test('unavailable inspection preserves the request without exposing an error or message body', { skip }, async (t) => {
  const w = await queuedWorld(t);
  const inspect = w.deps.inspectRetainedDeliveries;
  w.deps.inspectRetainedDeliveries = async (opts) => {
    if (opts.previous) throw new Error('private queue error');
    return inspect(opts);
  };
  const log = [];
  const report = await restart({ ...w.opts, sigterm: true }, w.deps, (m) => log.push(m));
  const status = readState(w.state);
  assert.ok(report.ok);
  assert.equal(status.queued_sends.after.scan, 'unavailable');
  assert.equal(status.queued_sends.requests[0].after, 'unavailable');
  assert.match(renderState(status), /reader failed/);
  assert.ok(renderState(status).includes(w.id));
  assert.doesNotMatch(JSON.stringify([log, report, status]), /private queue/);
  assert.equal(w.sends.length, 1);
});

test('cancelling during the receipt check does not send Quit', { skip }, async (t) => {
  const w = await queuedWorld(t);
  const run = {}, inspect = w.deps.inspectRetainedDeliveries;
  w.deps.inspectRetainedDeliveries = async (opts) => {
    void stopped({ sig: 'SIGTERM', run, deps: w.deps });
    return inspect(opts);
  };
  await restart(w.opts, w.deps, () => {}, run);
  assert.equal(w.deps.restartState().failed.stage, 'stopped');
  assert.equal(w.deps.restartState().intent, undefined);
  assert.ok(!w.hk.includes('do menu'));
  assert.equal(w.opens, 0);
  assert.equal(w.sends.length, 1);
});

test('a changed state directory invalidates the snapshot instead of starting discovery again', { skip }, async (t) => {
  const w = await queuedWorld(t);
  const open = w.deps.open;
  w.deps.open = async () => {
    w.deps.shepherdState = path.join(w.state, 'empty');
    return open();
  };
  const report = await restart(w.opts, w.deps);
  assert.deepEqual(report.queued_sends.after.reasons, ['invalid-previous']);
  assert.equal(report.queued_sends.requests[0].after, 'unavailable');
  assert.equal(w.sends.length, 1);
});

test('a message delivered while Quit waits for a person is no longer outstanding at the actual quit', { skip }, async (t) => {
  const w = await queuedWorld(t);
  w.personLeft = 1;
  const sleep = w.deps.sleep;
  w.deps.sleep = async (ms) => { if (ms === 10000) w.arrive(); else await sleep(ms); };
  const report = await restart(w.opts, w.deps);
  assert.equal(w.hk.filter((s) => s === 'do menu').length, 2);
  assert.deepEqual(report.queued_sends.requests, []);
  assert.equal(report.queued_sends.outstandingTotal, null);
  assert.equal(w.sends.length, 1);
});

test('restart reports missing enqueue records instead of claiming the queue was empty', { skip }, async (t) => {
  const w = await world({ sessions: [] });
  t.after(w.done);
  w.startedAt = Date.now() - 600000;
  const report = await restart(w.opts, w.deps);
  assert.equal(report.queued_sends.before.scan, 'unavailable');
  const text = renderState(readState(w.state));
  assert.match(text, /retained checks unavailable/);
  assert.doesNotMatch(text, /0 waiting|0 unresolved|0 unconfirmed/);
});

test('the fake app reads the current database without starting processes and refuses writes', { skip }, async (t) => {
  const sync = t.mock.method(childProcess, 'spawnSync');
  const spawn = t.mock.method(childProcess.ChildProcess.prototype, 'spawn');
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const w = await world({ sessions: sessions() });
  t.after(w.done);
  assert.deepEqual((await plan(w.opts, w.deps)).ask_to_settle.map((s) => s.id), [A, C]);
  makeHome(w.home, [{ id: B, running: true, events: MID_TURN }]);
  await assert.rejects(w.deps.sql('DELETE FROM sessions'), /readonly|read-only/i);
  await assert.rejects(w.deps.sql('SELECT * FROM missing'), /no such table/);
  assert.deepEqual((await plan(w.opts, w.deps)).ask_to_settle.map((s) => s.id), [B]);
  assert.equal(sync.mock.callCount() + spawn.mock.callCount(), 0);
});

test('restart: a frozen running flag still earns a checkpoint request, but a finished turn gets no resume prompt', { skip }, async (t) => {
  const refuse = [A, B, C];
  const w = await world({ noQuitItem: true, appOpts: { refuse }, sessions: [
    { id: A, title: 'Finished', running: true, events: FINISHED },
    { id: B, title: 'Interrupted', running: true, events: MID_TURN },
    { id: C, title: 'New prompt', running: true, events: [...FINISHED, ['user.message']] },
  ] });
  t.after(w.done);
  const preview = await plan(w.opts, w.deps);
  assert.deepEqual(preview.ask_to_settle.map((s) => s.id), [A, B, C]);
  assert.deepEqual(w.app.received, []);
  const open = w.deps.open;
  let atRelaunch;
  w.deps.open = () => { atRelaunch = w.app.received.length; refuse.length = 0; return open(); };
  w.deps.restartSnapshot = async () => ({ sessions: [{ id: A }, { id: B }, { id: C }] });
  const lines = [];
  const r = await restart(w.opts, w.deps, (line) => lines.push(line));
  assert.deepEqual(w.app.received.filter((m) => /Heads up/.test(m.prompt)).map((m) => m.id).sort(), [A, B, C]);
  assert.deepEqual(w.app.received.slice(atRelaunch).map((m) => m.id).sort(), [B, C]);
  assert.equal(r.ok, true);
  assert.deepEqual(r.resume.map((s) => [s.id, s.outcome]), [[B, 'resumed'], [C, 'resumed']]);
  assert.deepEqual(r.left_alone.map((s) => s.id), [A]);
  assert.match(r.left_alone[0].why, /last turn finished.*no new work/);
  assert.match(lines.join('\n'), /aaaaaaaa.*Finished.*left alone.*last turn finished/);
  assert.match(lines.at(-1), /resumed 2.*left alone: 1/);
  assert.doesNotMatch(lines.join('\n'), /every session resumed|NOT RESUMED/);
  w.deps.lastWrite(r);
  const status = readState(w.state);
  assert.equal(status.not_resumed, undefined);
  assert.deepEqual(status.result.left_alone, r.left_alone);
  assert.match(renderState(status), /aaaaaaaa.*Finished.*left alone.*last turn finished/);
  const { verified } = JSON.parse(fs.readFileSync(path.join(w.state, 'restart-verified.json')));
  assert.deepEqual([verified.resumed, verified.not_resumed], [2, []]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(w.deps.shepherdState, 'resume-last.json'))).resumed, [B, C]);
  assert.equal(preview.resume.find((s) => s.id === A).check_finished, true);
  assert.match(render(preview), /resume candidates.*aaaaaaaa/);
  assert.doesNotMatch(render(preview), /would resume|resume 3 session/);
});

test('restart: an ended turn still waits on the running flag, and a deferral still earns a resume', { skip }, async (t) => {
  const drop = [A, B];
  const w = await world({ sessions: [A, B].map((id) => ({ id, running: true, events: FINISHED })), appOpts: {
    drop, react: (id, prompt, append) => {
      if (!/Heads up/.test(prompt)) return;
      append('assistant.turn_start');
      if (id === B) append('assistant.message', { content: 'DEFER: 2 lanes running, about 1 min' });
      append('session.task_complete');
      append('assistant.turn_end');
    },
  } });
  t.after(w.done);
  const open = w.deps.open;
  w.deps.open = () => { drop.length = 0; return open(); };
  w.opts.t.settleMax = 500;
  const r = await restart(w.opts, w.deps);
  assert.deepEqual(r.interrupted_at_quit, [A, B]);
  assert.deepEqual(r.deferred_at_quit, [{ id: B, lanes: 2, minutes: 1 }]);
  assert.deepEqual(r.left_alone.map((s) => s.id), [A]);
  assert.deepEqual(w.app.received.filter((m) => /restarted at/.test(m.prompt)).map((m) => m.id), [B]);
});

test('restart: a planned success honors earlier debt and leaves skipped debt intact', { skip }, async (t) => {
  const w = await world({ sessions: [A, B].map((id) => ({ id, events: FINISHED })) });
  t.after(w.done);
  w.deps.owed.set([A, B], 'an earlier recovery');
  const opts = { ...w.opts, skip: [B.slice(0, 8)] };
  const preview = await plan(opts, w.deps);
  const r = await restart(opts, w.deps);
  assert.deepEqual(w.app.received.map((m) => m.id), [A]);
  assert.equal(r.ok, true);
  assert.deepEqual(preview.ask_to_settle, []);
  assert.deepEqual(preview.resume.map((s) => [s.id, s.check_finished]), [[A, false]]);
  assert.deepEqual(w.deps.owed.get(), [B]);
});

test('restart: asks working sessions to settle, quits, relaunches, resumes the working ones and checks they took a turn', { skip: skip || !haveSqlite() }, async () => {
  const w = await world({ sessions: sessions(), systemSql: true });
  const r = await restart(w.opts, w.deps);
  await w.done();
  assert.equal(r.ok, true, JSON.stringify(r.failed || r.resume));
  assert.deepEqual(r.before.filter((s) => s.state === 'busy').map((s) => s.id), [A, C]);
  assert.deepEqual(w.app.received.filter((m) => /Heads up/.test(m.prompt)).map((m) => m.id).sort(), [A, C], 'only working sessions are asked to settle');
  assert.deepEqual(r.resume.map((x) => [x.id, x.outcome]).sort(), [[A, 'resumed'], [C, 'resumed']], 'the idle session and the old crash flag are left alone');
  assert.match(w.app.received.find((m) => /restarted at/.test(m.prompt)).prompt, /for a Desk runtime upgrade; resume where you left off/);
  assert.ok(w.hk[0] === 'ls Fake Copilot' && w.hk.includes('do menu'));
  assert.equal(w.opens, 1);
  assert.deepEqual(w.kills, [], 'a menu quit needs no signal');
  assert.deepEqual(r.interrupted_at_quit.sort(), [A, C], 'they were still working when the quit came: recorded as interrupted');
});

test('restart on a Mac that keeps the app open: only a session working in this app process is asked, and only one named is resumed', { skip }, async (t) => {
  for (const [also, resumed] of [[[], []], [[C], [C]]]) {
    const w = await world({ sessions: sessions() });
    t.after(w.done);
    w.deps.keepOpen = () => true;
    w.startedAt = Date.now() + 1000; // C's turn began before this app process; the app marks only A running
    const opts = { ...w.opts, also };
    const p = await plan(opts, w.deps);
    assert.deepEqual([p.ask_to_settle.map((s) => s.id), p.resume.map((s) => s.id)], [[A], resumed]);
    const r = await restart(opts, w.deps);
    assert.equal(r.ok, true, JSON.stringify(r.failed || r.resume));
    assert.deepEqual(w.app.received.filter((m) => /Heads up/.test(m.prompt)).map((m) => m.id), [A]);
    assert.deepEqual(r.resume.map((x) => x.id), resumed);
    assert.equal(w.opens, 1);
  }
  assert.equal(appRestores({ keepOpen: () => { throw new Error('bad JSON'); } }), true, 'an unreadable config resumes nothing');
  assert.equal(appRestores({ keepOpen: () => false }), false);
  const cut = [{ id: C, state: 'busy', running: false }, { id: A, state: 'busy', running: true }];
  assert.deepEqual(liveSessions({ keepOpen: () => true }, cut, NaN).map((x) => x.state), ['idle', 'busy'], 'no start time: only what the app marks running');
});

test('restart: a session that is making progress gets time past the quiet window, and one that says ready is not waited for', { skip }, async () => {
  const w2 = await world({ sessions: sessions(), appOpts: { react: (id, prompt, append) => {
    if (!/Heads up/.test(prompt)) return;
    if (id === A) append('assistant.message', { content: 'Pushed.\nREADY-TO-RESTART', toolRequests: [] });
    // C keeps stepping for longer than the quiet window, then ends its turn.
    if (id === C) { for (let i = 1; i <= 4; i++) setTimeout(() => append('tool.execution_complete', {}), i * 120); setTimeout(() => { append('assistant.message', { toolRequests: [] }); append('assistant.turn_end'); }, 600); }
  } } });
  w2.opts.t = { ...w2.opts.t, settle: 300, settleMax: 5000 };
  const t0 = Date.now();
  const r = await restart(w2.opts, w2.deps);
  await w2.done();
  assert.equal(r.ok, true, JSON.stringify(r.failed || r.resume));
  assert.deepEqual(r.said_ready, [A]);
  assert.deepEqual(r.settled.sort(), [A, C]);
  assert.deepEqual(r.interrupted_at_quit, [], 'nothing was cut off');
  assert.ok(Date.now() - t0 >= 600, 'it waited for C, which was still stepping after the quiet window had passed once');
  assert.match(w2.app.received.find((m) => /Heads up/.test(m.prompt)).prompt, /exactly READY-TO-RESTART/);
});

test('restart: a session that goes quiet is cut off after the quiet window, not after the whole cap', { skip }, async () => {
  const w = await world({ sessions: sessions() });
  w.opts.t = { ...w.opts.t, settle: 200, settleMax: 60000 };
  const t0 = Date.now();
  const r = await restart(w.opts, w.deps);
  await w.done();
  const elapsed = Date.now() - t0;
  assert.ok(elapsed >= w.opts.t.settle && elapsed < 5000);
  assert.deepEqual(r.steps.find((s) => s.step === 'settle ended').went_quiet.sort(), ['aaaaaaaa', 'cccccccc']);
  assert.deepEqual(r.interrupted_at_quit.sort(), [A, C]);
});

for (const replacement of [null, 200, 100]) {
  test(`restart: the app exits during settle ${replacement ? `and comes back with pid ${replacement}` : 'with only a helper left'}`, { skip }, async (t) => {
    const w = await world({ sessions: sessions() });
    t.after(w.done);
    w.startedAt = Date.now() - 600000;
    w.deps.restartSnapshot = async () => ({ sessions: [{ id: A }, { id: B }] });
    const sleep = w.deps.sleep;
    let passes = 0;
    w.deps.sleep = async (ms) => {
      if (ms !== 5000) return sleep(ms);
      assert.equal(++passes, 1, 'do not wait another pass for a session in a dead app');
      fs.appendFileSync(w.deps.historyPath(A), `${ev('session.shutdown')}\n`);
      w.procs = replacement ? [{ ...w.procs[0], pid: replacement }] : [{ pid: 102, ppid: 1, command: `${BUNDLE}/Contents/MacOS/helper` }];
      w.startedAt = Date.now();
    };
    if (replacement) w.deps.windowOpen = async () => false;
    const r = await restart({ ...w.opts, also: [B], skip: [C], sigterm: replacement === 100 }, w.deps);
    assert.equal(r.ok, true, JSON.stringify(r.failed));
    assert.equal(passes, 1);
    assert.deepEqual(r.interrupted_at_quit, [A]);
    assert.deepEqual(r.resume.map((s) => [s.id, s.outcome]).sort(), [[A, 'resumed'], [B, 'resumed']]);
    assert.match(r.steps.map((s) => s.step).join(' '), /exited on its own/);
    assert.equal(w.opens, replacement ? 0 : 1);
    assert.deepEqual(w.kills, []);
    assert.ok(!w.hk.includes('do menu'));
    assert.equal(w.deps.restartState().quit_sent, false);
    assert.equal((await resumeOnly(w.opts, w.deps)).skipped, 'already resumed');
  });
}

test('restart: losing the app during the retry pause ends the wait without asking the replacement', { skip }, async (t) => {
  const w = await world({ sessions: [sessions()[0]], appOpts: { refuse: [A] } });
  t.after(w.done);
  w.deps.sleep = async (ms) => {
    assert.ok(ms <= 5000);
    w.procs = [{ ...w.procs[0], pid: 200 }];
  };
  const r = await restart({ ...w.opts, resume: false }, w.deps);
  assert.ok(r.ok);
  assert.equal(w.app.received.length, 1);
  assert.deepEqual(w.kills, []);
  assert.equal(w.opens, 0);
});

test('restart: an unreadable start time is not proof that the app exited', { skip }, async (t) => {
  const w = await world({ sessions: [sessions()[0]] });
  t.after(w.done);
  w.startedAt = Date.now() - 600000;
  w.deps.sleep = async () => { w.startedAt = NaN; };
  const r = await restart({ ...w.opts, resume: false, t: { settleMax: 0 } }, w.deps);
  assert.equal(r.failed?.stage, 'quit');
  assert.deepEqual(w.kills, []);
  assert.ok(!w.hk.includes('do menu'));
  assert.equal(w.opens, 0);
});

test('restart: an empty process read cannot count the original app as its own replacement', { skip }, async (t) => {
  const w = await world({ sessions: [sessions()[0]] });
  t.after(w.done);
  w.startedAt = Date.now() - 600000;
  const ps = w.deps.ps;
  w.deps.sleep = async () => {
    w.deps.ps = async () => { w.deps.ps = ps; return []; };
  };
  const r = await restart({ ...w.opts, resume: false }, w.deps);
  assert.equal(r.ok, false);
  assert.equal(w.deps.generation.get(), null);
  assert.deepEqual(w.kills, []);
  assert.ok(!w.hk.includes('do menu'));
  assert.equal(w.opens, 0);
});

test('restart: when the quit is refused the app is untouched, and the sessions that were asked to stop are told to carry on', { skip }, async () => {
  const w = await world({ sessions: sessions(), person: 1000 });
  w.opts.t.person = 100;
  const r = await restart(w.opts, w.deps);
  await w.done();
  assert.equal(r.failed.stage, 'quit');
  const told = w.app.received.filter((m) => /was called off/.test(m.prompt)).map((m) => m.id).sort();
  assert.deepEqual(told, [A, C]);
  assert.match(w.app.received.find((m) => /was called off/.test(m.prompt)).prompt, /nothing was stopped\. Carry on/);
  assert.equal(w.opens, 0);
});

test('restart: a session that defers is asked again at its estimate and waited for; one still deferring at the ceiling is resumed with its lanes named', { skip }, async () => {
  let rechecks = 0;
  const w = await world({ sessions: sessions(), appOpts: { react: (id, prompt, append) => {
    if (/Heads up/.test(prompt)) append('assistant.message', { content: `Lanes are mid-run.\nDEFER: ${id === A ? 2 : 4} lanes running, about 1 min`, toolRequests: [] });
    if (/Recheck for the restart/.test(prompt) && id === A) { rechecks++; append('assistant.message', { content: 'Pushed.\nREADY-TO-RESTART', toolRequests: [] }); }
  } } });
  w.opts.t = { ...w.opts.t, settle: 300, settleMax: 1500, recheckMin: 100, recheckMax: 100 };
  const t0 = Date.now();
  const r = await restart(w.opts, w.deps);
  await w.done();
  assert.equal(r.ok, true, JSON.stringify(r.failed || r.resume));
  assert.ok(Date.now() - t0 >= 1400, 'it waited for C until the ceiling');
  assert.deepEqual(r.said_ready, [A], 'A deferred, was asked again and said ready');
  assert.equal(rechecks, 1, 'once ready, A is not asked again');
  assert.deepEqual(r.interrupted_at_quit, [C]);
  assert.deepEqual(r.deferred_at_quit, [{ id: C, lanes: 4, minutes: 1 }]);
  assert.ok(w.app.received.filter((m) => m.id === C && /Recheck for the restart/.test(m.prompt)).length >= 2, 'C is asked again at each estimate');
  assert.match(w.app.received.find((m) => m.id === C && /restarted at/.test(m.prompt)).prompt, /You had said 4 lanes were still running \(about 1 min from done\): the restart went ahead without waiting longer/);
  assert.doesNotMatch(w.app.received.find((m) => m.id === A && /restarted at/.test(m.prompt)).prompt, /You had said/);
});

test('restart: a session that checkpoints and keeps working stays active while another defers, and both resume after the restart', { skip }, async () => {
  let cRechecks = 0;
  let aStepsWhileWaiting = 0;
  const timers = [];
  const w = await world({ sessions: sessions(), appOpts: { react: (id, prompt, append) => {
    if (/Heads up/.test(prompt) && id === A) {
      // A saves a checkpoint, emits READY-TO-RESTART in a mid-turn message with toolRequests, and keeps working.
      append('assistant.message', { content: 'Checkpointed and pushed.\nREADY-TO-RESTART', toolRequests: [{ toolCallId: 'tc-a1', name: 'bash' }] });
      for (let i = 1; i <= 3; i++) timers.push(setTimeout(() => { aStepsWhileWaiting++; append('tool.execution_complete', { toolCallId: `tc-a${i}` }); }, i * 80));
    }
    if (/Heads up/.test(prompt) && id === C) {
      append('assistant.message', { content: 'Lanes mid-run.\nDEFER: 2 lanes running, about 1 min', toolRequests: [{ toolCallId: 'tc-c1', name: 'bash' }] });
    }
    if (/Recheck for the restart/.test(prompt) && id === C) {
      cRechecks++;
      if (cRechecks >= 2) append('assistant.message', { content: 'Checkpoint pushed.\nREADY-TO-RESTART', toolRequests: [{ toolCallId: 'tc-c2', name: 'bash' }] });
    }
  } } });
  w.opts.t = { ...w.opts.t, settle: 300, settleMax: 5000, recheckMin: 120, recheckMax: 120 };
  const r = await restart(w.opts, w.deps);
  for (const id of timers) clearTimeout(id);
  await w.done();
  assert.equal(r.ok, true, JSON.stringify(r.failed || r.resume));
  assert.deepEqual(r.said_ready.sort(), [A, C], 'both sessions reached ready while continuing to work');
  assert.deepEqual(r.settled.sort(), [A, C]);
  assert.deepEqual(r.interrupted_at_quit, []);
  assert.ok(aStepsWhileWaiting >= 2, 'A kept executing work while C deferred');
  assert.equal(w.app.received.filter((m) => m.id === A && /Recheck/.test(m.prompt)).length, 0, 'A is not re-asked once ready');
  assert.deepEqual(r.resume.map((x) => [x.id, x.outcome]).sort(), [[A, 'resumed'], [C, 'resumed']]);
});

test('restart: a session something already continued is not messaged twice, and one the app drops is reported', { skip }, async () => {
  const w = await world({ sessions: sessions(), appOpts: { drop: [C] } });
  w.deps.restartSnapshot = async () => ({ sessions: [{ id: A }, { id: C }] });
  // After the relaunch a resumer (not us) has already written to A.
  const open = w.deps.open;
  w.deps.open = async (...a) => { const x = await open(...a); fs.appendFileSync(path.join(w.home, 'session-state', A, 'events.jsonl'), `${ev('user.message', {}, Date.now() + 5000)}\n${ev('assistant.turn_start', {}, Date.now() + 5001)}\n`); return x; };
  const r = await restart(w.opts, w.deps);
  await w.done();
  assert.equal(r.ok, false);
  assert.equal(r.resume.find((x) => x.id === A).outcome, 'already continued');
  const { verified } = JSON.parse(fs.readFileSync(path.join(w.state, 'restart-verified.json')));
  assert.deepEqual([verified.resumed, verified.already_continued, verified.not_resumed.map((s) => s.id)], [0, 1, [C]]);
  assert.match(r.resume.find((x) => x.id === C).outcome, /^NOT RESUMED after 2 tries \(delivered but no new turn\)/);
  assert.equal(w.app.received.filter((m) => m.id === A && /restarted at/.test(m.prompt)).length, 0);
});

test('restart: a resumed session that switches branch before the check is a good restart; one with no turn is not (#2032)', { skip }, async (t) => {
  for (const [mover, ok] of [[A, true], [B, false]]) {
    const w = await world({ sessions: sessions() });
    t.after(w.done);
    const resumed = () => w.app.received.some((m) => m.id === A && /restarted at/.test(m.prompt));
    w.deps.restartSnapshot = async () => ({ at: new Date().toISOString(), sessions: [{ id: A }, { id: B }], trees: Object.fromEntries([A, B].map((id) => [id, { path: `/${id}`, branch: id === mover && resumed() ? 'moved' : 'main', status: '' }])) });
    const lines = [];
    const r = await restart(w.opts, w.deps, (l) => lines.push(l));
    assert.equal(r.ok, ok, JSON.stringify(r.failed));
    if (ok) assert.equal(r.failed, undefined);
    else assert.match(lines.join('\n'), /FAILED at verify: bbbbbbbb: branch main -> moved/);
    assert.equal(readState(w.state).state, ok ? 'done' : 'failed');
  }
});

test('restart: a session another resumer messaged but that never took a turn still gets ours', { skip }, async () => {
  const w = await world({ sessions: sessions() });
  const open = w.deps.open;
  w.deps.open = async (...a) => { const x = await open(...a); fs.appendFileSync(path.join(w.home, 'session-state', A, 'events.jsonl'), `${ev('user.message', {}, Date.now() + 5000)}\n`); return x; };
  const r = await restart(w.opts, w.deps);
  await w.done();
  assert.deepEqual(r.resume.find((x) => x.id === A), { id: A, title: 'busy a', why: r.resume.find((x) => x.id === A).why, outcome: 'resumed', tries: 1 });
});

test('--skip leaves a session out of the ask, the targets and the resume; the resume text says what was stopped', { skip }, async () => {
  const w = await world({ sessions: sessions() });
  assert.deepEqual((await plan({ ...w.opts, skip: [A.slice(0, 8)] }, w.deps)).resume.map((x) => x.id), [C]);
  const r = await restart({ ...w.opts, skip: [A.slice(0, 8)], also: [A] }, w.deps);
  await w.done();
  assert.deepEqual(r.resume.map((x) => x.id), [C]);
  assert.equal(w.app.received.some((m) => m.id === A), false, 'a skipped session gets no message at all');
  assert.match(w.app.received.find((m) => /restarted at/.test(m.prompt)).prompt, /Your background subagents and shell jobs were stopped; restart any unfinished ones from their pushed state\.$/);
});

test('restart: a session the app has archived is reported gone, not retried', { skip }, async () => {
  const w = await world({ sessions: sessions(), appOpts: { refuse: [A] } });
  const r = await restart({ ...w.opts, also: [D] }, w.deps);
  await w.done();
  assert.match(r.resume.find((x) => x.id === A).outcome, /^gone: session .* is archived/);
  assert.equal(r.resume.find((x) => x.id === D).outcome, 'resumed', '--also names a session that was not working');
  assert.equal(w.app.received.filter((m) => m.id === A && /restarted at/.test(m.prompt)).length, 1);
});

test('restart: the only session not resumed was archived on purpose, so the restart succeeds and --status says archived', { skip }, async () => {
  const w = await world({ sessions: sessions(), appOpts: { refuse: [A] } });
  const statuses = [];
  const r = await restart(w.opts, { ...w.deps, status: (o) => statuses.push(o) });
  await w.done();
  assert.match(r.resume.find((x) => x.id === A).outcome, /^gone/);
  assert.equal(r.ok, true);
  const last = statuses.at(-1);
  assert.equal(last.state, 'done');
  assert.deepEqual(last.archived, [A]);
  assert.equal(last.not_resumed, undefined);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-state-'));
  fs.writeFileSync(path.join(dir, 'status.json'), JSON.stringify({ started: '2026-11-16T10:00:00.000Z', updated: '2026-11-16T10:01:00.000Z', ...last }));
  const text = renderState(readState(dir));
  assert.match(text, /^restart-copilot DONE/);
  assert.match(text, new RegExp(`archived, not resumed: ${A.slice(0, 8)}`));
  assert.doesNotMatch(text, /\n  not resumed:/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('restart: the Quit menu call carries the person\'s --why, or the scheduled job\'s own', { skip }, async () => {
  const w = await world({ sessions: sessions() });
  w.opts.why = 'Ari asked me to restart for Remote access';
  const r = await restart(w.opts, w.deps);
  assert.equal(r.ok, true);
  assert.deepEqual(w.whys, ['Ari asked me to restart for Remote access']);
  const w2 = await world({ sessions: sessions() });
  delete w2.opts.why;
  assert.equal((await restart(w2.opts, w2.deps)).ok, true);
  assert.match(w2.whys[0], /scheduled restart-copilot job.*Ari/);
  w.done(); w2.done();
});

test('restart: waits while someone is using the Mac, then quits; never quits over them', { skip }, async () => {
  const w = await world({ sessions: sessions(), person: 2 });
  const r = await restart(w.opts, w.deps);
  assert.equal(r.ok, true);
  assert.equal(w.hk.filter((x) => x === 'do menu').length, 3, 'two refusals, then the quit');
  const w2 = await world({ sessions: sessions(), person: 1000 });
  w2.opts.t.person = 100;
  const r2 = await restart(w2.opts, w2.deps);
  await w.done(); await w2.done();
  assert.equal(r2.ok, false);
  assert.equal(r2.failed.stage, 'quit');
  assert.match(r2.failed.why, /hackamore refused the Quit menu item: someone is using this Mac/);
  assert.equal(w2.opens, 0, 'the app is left running');
});

test('restart: a straggler gets SIGTERM by exact pid; one that will not die stops the run before any relaunch', { skip }, async () => {
  const w = await world({ sessions: sessions(), stubborn: true });
  w.deps.hk = async (argv) => { if (argv[0] === 'ls') return { code: 0, json: { actions: [{ name: 'menu', input: { properties: { item: { enum: ['App > Quit Fake'] } } } }] } }; w.procs = w.procs.filter((p) => p.pid === 101); return { code: 0, json: {} }; };
  const r = await restart(w.opts, w.deps);
  await w.done();
  assert.equal(r.ok, true);
  assert.deepEqual(w.kills, [[101, 'SIGTERM']]);
  const w2 = await world({ sessions: sessions(), stubborn: true });
  w2.deps.kill = () => true;
  const r2 = await restart(w2.opts, w2.deps);
  await w2.done();
  assert.equal(r2.failed.stage, 'quit');
  assert.match(r2.failed.why, /still running after the quit, a SIGTERM and a SIGKILL: 100, 101/);
  assert.equal(w2.opens, 0);
});

// 2026-11-16: three processes outlived the quit and a SIGTERM, the run FAILED with "Nothing was relaunched", and the Dock
// showed the app "Running in Background" with no window until a person clicked it.
test('restart: stragglers that survive SIGTERM get SIGKILL, only while they still run the command they ran at the quit', { skip }, async () => {
  const w = await world({ sessions: sessions(), stubborn: true });
  w.deps.hk = async (argv) => { if (argv[0] === 'ls') return { code: 0, json: { actions: [{ name: 'menu', input: { properties: { item: { enum: ['App > Quit Fake'] } } } }] } }; w.procs = w.procs.filter((p) => p.pid === 101 || p.pid === 102); return { code: 0, json: {} }; };
  w.procs.push({ pid: 102, ppid: 100, command: 'helper --gpu' });
  w.deps.kill = (pid, sig) => {
    w.kills.push([pid, sig]);
    if (sig === 'SIGKILL') w.procs = w.procs.filter((p) => p.pid !== pid);
    // 102 exits on SIGTERM and its pid is reused by an unrelated program that must never be killed.
    if (pid === 102 && sig === 'SIGTERM') w.procs = [...w.procs.filter((p) => p.pid !== 102), { pid: 102, ppid: 1, command: '/usr/bin/unrelated' }];
    return true;
  };
  const r = await restart(w.opts, w.deps);
  await w.done();
  assert.equal(r.ok, true, JSON.stringify(r.failed));
  assert.deepEqual(w.kills, [[101, 'SIGTERM'], [102, 'SIGTERM'], [101, 'SIGKILL']]);
  assert.equal(w.opens, 1);
});

test('restart: an app that will not die or will not come back is retried, and the agent is told once as the last resort', { skip }, async () => {
  const w = await world({ sessions: sessions(), stubborn: true });
  w.deps.kill = () => true;
  const told = [];
  w.deps.tell = async (m) => { told.push(m); };
  const r = await restart(w.opts, w.deps);
  await w.done();
  assert.equal(r.failed.stage, 'quit');
  assert.equal(told.length, 1);
  assert.match(told[0], /could not finish.*SIGKILL/);
  const w2 = await world({ sessions: sessions() });
  let tries = 0;
  w2.deps.open = async () => { tries++; if (tries < 2) return { code: 1, stderr: 'LSOpenURLsWithRole() failed' }; w2.startedAt = Date.now(); w2.procs = [{ pid: 200, ppid: 1, command: `${BUNDLE}/Contents/MacOS/fake` }]; return { code: 0, stderr: '' }; };
  w2.opts.t = { ...w2.opts.t, relaunchPause: 1 };
  const r2 = await restart(w2.opts, w2.deps);
  await w2.done();
  assert.equal(r2.ok, true, JSON.stringify(r2.failed));
  assert.equal(tries, 2, 'the relaunch is retried, not abandoned at the first failure');
  const w3 = await world({ sessions: sessions() });
  const told3 = [];
  w3.deps.tell = async (m) => { told3.push(m); };
  w3.deps.open = async () => ({ code: 1, stderr: 'no' });
  w3.opts.t = { ...w3.opts.t, relaunchPause: 1 };
  const r3 = await restart(w3.opts, w3.deps);
  await w3.done();
  assert.equal(r3.failed.stage, 'relaunch');
  assert.equal(told3.length, 1, 'one message through the agent, never silence');
});

test('restart: an app running without a window gets one opened; one that never shows a window is told to the agent', { skip }, async () => {
  const w = await world({ sessions: sessions() });
  const opens = [];
  const open = w.deps.open;
  w.deps.open = async (app, o) => { opens.push(o.background); return open(app, o); };
  let shown = false;
  w.deps.windowOpen = async () => shown;
  const open2 = w.deps.open;
  w.deps.open = async (app, o) => { const x = await open2(app, o); if (o.background === false) shown = true; return x; };
  const r = await restart(w.opts, w.deps);
  await w.done();
  assert.equal(r.ok, true, JSON.stringify(r.failed));
  assert.deepEqual(opens, [true, false], 'launched in the background, then opened in front when no window showed');
  const w2 = await world({ sessions: sessions() });
  const told = [];
  w2.deps.tell = async (m) => { told.push(m); };
  w2.deps.windowOpen = async () => false;
  w2.opts.t = { ...w2.opts.t, window: 50 };
  const r2 = await restart(w2.opts, w2.deps);
  await w2.done();
  assert.equal(r2.failed.stage, 'relaunch');
  assert.match(r2.failed.why, /no window opened/);
  assert.equal(told.length, 1);
});

// The app's process is named `github`, not "GitHub Copilot"; System Events could not find it. hackamore's read can.
test('restart: the window is read through hackamore and matched by pid, so the process name does not matter', { skip }, async () => {
  const ls = (state) => ({ code: 0, json: { state, actions: [{ name: 'menu', input: { properties: { item: { enum: ['App > Quit Fake'] } } } }] } });
  assert.equal(windowFromLs(ls({ app: { name: 'GitHub Copilot', pid: 200 }, window: { title: 'Copilot' } }), 200), true);
  assert.equal(windowFromLs(ls({ app: { name: 'GitHub Copilot', pid: 200 }, window: null }), 200), false);
  assert.equal(windowFromLs(ls({ app: { name: 'GitHub Copilot', pid: 999 }, window: null }), 200), null, 'another process is not this app');
  assert.equal(windowFromLs({ code: 2, json: null }, 200), null);
  const w = await world({ sessions: sessions() });
  w.procs = [{ pid: 100, ppid: 1, command: `${BUNDLE}/Contents/MacOS/github` }, { pid: 101, ppid: 100, command: 'runtime --server' }];
  delete w.deps.windowOpen;
  let shown = false;
  const hk = w.deps.hk;
  w.deps.hk = async (argv, o) => (argv[0] === 'ls' && w.opens ? ls({ app: { name: 'GitHub Copilot', pid: 200 }, window: shown ? { title: 'Copilot' } : null }) : hk(argv, o));
  const open = w.deps.open;
  const fronts = [];
  w.deps.open = async (a, o) => { if (o.background === false) { shown = true; fronts.push(1); } const x = await open(a, o); w.procs = w.procs.map((p) => ({ ...p, command: p.command.replace('/fake', '/github') })); return x; };
  const r = await restart(w.opts, w.deps);
  await w.done();
  assert.equal(r.ok, true, JSON.stringify(r.failed));
  assert.equal(fronts.length, 1, 'no window was read through hackamore, so one was opened in front');
});

test('restart: the run log names the sessions that defer, not just how many', { skip }, async () => {
  const w = await world({ sessions: sessions(), appOpts: { react: (id, prompt, append) => {
    if (/Heads up/.test(prompt)) append('assistant.message', { content: 'Lanes are mid-run.\nDEFER: 4 lanes running, about 1 min', toolRequests: [] });
  } } });
  w.opts.t = { ...w.opts.t, settle: 300, settleMax: 700, recheckMin: 100, recheckMax: 100, beat: 100 };
  const lines = [];
  await restart(w.opts, w.deps, (m) => lines.push(m));
  await w.done();
  assert.ok(lines.some((l) => /waiting for \d+ session\(s\): 2 deferred \(aaaaaaaa "busy a", cccccccc "busy c"\)/.test(l)), lines.filter((l) => /waiting/.test(l)).join(' | '));
});

test('restart: a frozen app (no Quit item, every settle message refused) is not waited for and is quit with SIGTERM', { skip }, async () => {
  const w = await world({ sessions: sessions(), noQuitItem: true, appOpts: { refuse: [A, C] } });
  w.opts.t = { ...w.opts.t, settle: 60000, settleMax: 60000 };
  const t0 = Date.now();
  const lines = [];
  const r = await restart({ ...w.opts, resume: false }, w.deps, (m) => lines.push(m));
  await w.done();
  assert.ok(Date.now() - t0 < 10000, 'it did not sit out the 60 s quiet window for sessions that never got the message');
  assert.ok(lines.some((l) => /no session took the message: the app is not answering/.test(l)), lines.join(' | '));
  assert.deepEqual(w.kills[0], [100, 'SIGTERM'], 'the main process is sent SIGTERM first');
  assert.deepEqual(r.interrupted_at_quit.sort(), [A, C]);
  assert.ok(lines.some((l) => /quit sent.*sigterm.*its UI is not answering/.test(l)), lines.join(' | '));
});

test('restart: sessions that take no message while the menu answers are not quit; the restart is called off', { skip }, async () => {
  const w = await world({ sessions: sessions(), appOpts: { refuse: [A, C] } });
  w.opts.t = { ...w.opts.t, sendTries: 2, sendPause: 10 };
  const lines = [];
  const r = await restart({ ...w.opts, resume: false }, w.deps, (m) => lines.push(m));
  await w.done();
  assert.equal(r.ok, false);
  assert.equal(r.failed.stage, 'settle');
  assert.equal(w.kills.length, 0, 'nothing was signalled');
  assert.ok(lines.some((l) => /slow, not frozen/.test(l)), lines.join(' | '));
});

test('plan: changes nothing and names what it would do; no Quit item or no hackamore is said plainly', { skip }, async () => {
  const w = await world({ sessions: sessions() });
  const p = await plan(w.opts, w.deps);
  assert.deepEqual([p.sessions.busy, p.resume.map((x) => x.id), p.quit.method, p.relaunch], [2, [A, C], 'menu', 'open -a "Fake Copilot"']);
  assert.equal(w.opens + w.kills.length, 0);
  assert.equal(w.hk.some((x) => x.startsWith('do')), false);
  const n = await world({ sessions: sessions(), noQuitItem: true });
  const frozen = (await plan(n.opts, n.deps)).quit;
  assert.deepEqual([frozen.method, frozen.pid], ['sigterm', 100], 'no Quit item means the UI is not answering: SIGTERM is the way out');
  assert.match(frozen.fallback, /sees no Quit menu item/);
  assert.equal((await plan({ ...n.opts, sigterm: true }, n.deps)).quit.method, 'sigterm');
  assert.match((await plan(n.opts, { ...n.deps, hackamore: null })).quit.why, /hackamore is not on PATH/);
  await w.done(); await n.done();
});

test('restart keeps status.json current: running at each step, then done, or failed with the sessions not resumed', { skip }, async () => {
  const w = await world({ sessions: sessions(), appOpts: { drop: [C] } });
  const seen = [];
  w.deps.status = (o) => seen.push(o);
  await restart(w.opts, w.deps);
  await w.done();
  assert.deepEqual([...new Set(seen.map((o) => o.state))], ['running', 'failed']);
  assert.ok(seen.every((o) => o.started && o.updated));
  assert.deepEqual(seen.at(-1).not_resumed, [C]);
  const w2 = await world({ sessions: sessions() });
  const seen2 = [];
  w2.deps.status = (o) => seen2.push(o);
  await restart(w2.opts, w2.deps);
  await w2.done();
  assert.equal(seen2.at(-1).state, 'done');
});

test('restart: an app that does not quit by itself gets SIGTERM to its own pid first, then what is left, and the log says why', { skip }, async () => {
  const w = await world({ sessions: sessions(), stubborn: true });
  const log = [];
  const hk = w.deps.hk;
  w.deps.hk = async (a) => (a[0] === 'ls' ? { code: 0, json: { actions: [{ name: 'menu', input: { properties: { item: { enum: ['App > Quit Fake'] } } } }], state: { elements: [{ role: 'button', label: 'Cancel', ref: 'button[Cancel]' }] } } } : hk(a));
  w.deps.sleep = (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5)));
  const r = await restart(w.opts, w.deps, (m) => log.push(m));
  await w.done();
  assert.equal(r.ok, true, JSON.stringify(r.failed));
  assert.deepEqual(w.kills, [[100, 'SIGTERM'], [101, 'SIGTERM']], 'the app first, then the straggler');
  assert.ok(log.some((l) => /the app did not quit within \d+ s of the Quit item \(its own process 100 is still running\).*no confirmation dialog, no Quit button/.test(l)), log.join('\n'));
});

test('fallback leaves the runner and unrelated arguments alone, names the alert and verifies the new app', { skip }, async (t) => {
  const w = await world({ sessions: sessions(), stubborn: true });
  t.after(w.done);
  w.startedAt = Date.now() - 600000;
  w.deps.selfPid = 102;
  w.procs.push({ pid: 102, ppid: 101, command: 'node housesitter restart-copilot' },
    { pid: 103, ppid: 102, command: 'ps' }, { pid: 104, ppid: 1, command: `log ${BUNDLE}/Contents/foo` });
  const hk = w.deps.hk;
  w.deps.hk = async (a) => {
    const r = await hk(a);
    if (a[0] === 'ls') r.json.state = { alerts: [{ owner: 'SecurityAgent' }], elements: [{ role: 'button', label: 'Quit', ref: 'alert' }] };
    return r;
  };
  w.opts.t.dialog = 1;
  w.deps.restartSnapshot = async () => ({ sessions: [{ id: A }], at: new Date().toISOString() });
  const log = [];
  const r = await restart(w.opts, w.deps, (m) => log.push(m));
  assert.deepEqual(w.kills, [[100, 'SIGTERM'], [101, 'SIGTERM']]);
  assert.ok(!w.hk.includes('do click'));
  assert.ok(log.some((l) => /SecurityAgent.*SIGTERM/.test(l)));
  assert.equal(w.opens, 1);
  assert.equal(r.ok, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(w.deps.shepherdState, 'resume-last.json'))).resumed.sort(), [A, C]);
  const verified = JSON.parse(fs.readFileSync(path.join(w.state, 'restart-verified.json')));
  assert.equal(verified.lastRestartAt, Date.parse(r.restarted_at));
  assert.equal(verified.verified.ok, true);
  assert.equal(verified.verified.resumed, 2);
});

test('detach cannot boot out a live restart even before it writes status', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-detach-'));
  const calls = [];
  const launchctl = async ([op]) => { calls.push(op); return { code: 0, stdout: 'state = running\n\tpid = 123\n', stderr: '' }; };
  const r = await detach({ home, node: 'node', bin: 'housesitter', args: [], launchctl });
  assert.equal(r.ok, false);
  assert.deepEqual(calls, ['print']);
});

test('cancel stops only the recorded foreground restart and reports when the app has already exited', { skip }, async (t) => {
  const w = await world({ sessions: [sessions()[0]] });
  t.after(w.done);
  const run = {}, runner = { pid: 777, ppid: 1, command: 'node /bin/housesitter.mjs --json restart-copilot --why private' };
  w.deps.selfPid = runner.pid;
  w.procs.push(runner);
  let start = Date.now() - 10000;
  w.deps.startedAt = async (pid) => pid === runner.pid ? start : start - 600000;
  w.deps.kill = (pid, sig) => {
    w.kills.push([pid, sig]);
    void stopped({ sig, run, deps: w.deps });
    return true;
  };
  const cancel = () => cancelRun({ stateDir: w.state, deps: w.deps, uid: 501, tries: 2, sleep: async () => run.stopping,
    launchctl: async () => ({ code: 1, stderr: 'no such job' }) });
  w.deps.sleep = async () => {
    assert.doesNotMatch(JSON.stringify(w.deps.restartState()), /private/);
    w.procs = [runner];
    start++;
    assert.equal((await cancel()).ok, false, 'same command under a reused pid');
    start--;
    w.procs = [{ ...runner, command: 'node unrelated.mjs' }];
    assert.equal((await cancel()).ok, false, 'a different command');
    assert.deepEqual(w.kills, []);
    w.procs = [runner];
    const result = await cancel();
    assert.ok(result.ok, result.why);
    assert.match(result.state.failed.why, /no longer running/);
    assert.doesNotMatch(result.state.failed.why, /was not touched|were told/);
  };
  await restart(w.opts, w.deps, () => {}, run);
  assert.deepEqual(w.kills, [[777, 'SIGTERM']]);
  assert.equal(w.opens, 0);
  assert.deepEqual(w.deps.restartState().told_to_carry_on, []);
  assert.equal(w.app.received.length, 1, 'only the checkpoint request');
});

test('cancel stops a matching launchd job through launchctl and counts only accepted messages', { skip }, async (t) => {
  const w = await world({ sessions: sessions(), appOpts: { refuse: [C] } });
  t.after(w.done);
  w.startedAt = Date.now() - 600000;
  w.procs.push({ pid: w.deps.selfPid, ppid: 1, command: 'node /a path/housesitter.mjs restart-copilot --resume' });
  const run = {}, calls = [];
  const launchctl = async ([op]) => {
    calls.push(op);
    if (op === 'bootout') await stopped({ sig: 'SIGTERM', run, deps: w.deps });
    return { code: 0, stdout: '\tpid = 999\n' };
  };
  w.deps.sleep = async () => {
    const result = await cancelRun({ stateDir: w.state, deps: w.deps, uid: 501, launchctl, tries: 1, sleep: async () => {} });
    assert.ok(result.ok, result.why);
    assert.match(result.state.failed.why, /1 of 2/);
  };
  await restart(w.opts, w.deps, () => {}, run);
  assert.deepEqual(calls, ['print', 'bootout']);
  assert.deepEqual(w.kills, []);
  assert.deepEqual(w.deps.restartState().told_to_carry_on, [A]);
});

test('an external stop cancels a refused retry but keeps a Quit accepted in flight', { skip }, async (t) => {
  for (const person of [1, 0]) {
    const w = await world({ sessions: [sessions()[0]], person });
    t.after(w.done);
    w.startedAt = Date.now() - 600000;
    const run = {}, hk = w.deps.hk;
    w.deps.hk = async (args) => {
      const r = await hk(args);
      if (args[0] === 'do') void stopped({ sig: 'SIGTERM', run, deps: w.deps });
      return r;
    };
    await restart(w.opts, w.deps, () => {}, run);
    assert.deepEqual(w.deps.restartState().told_to_carry_on, person ? [A] : undefined);
    assert.equal(w.hk.filter((s) => s === 'do menu').length, 1);
    assert.equal(w.opens, 0);
    assert.equal(w.deps.restartState().failed.stage, 'stopped');
    assert.equal(Boolean(w.deps.restartState().intent), !person);
  }
});

test('two restarts at once: the one still waiting for a person sees the app was restarted and quits nothing', { skip }, async (t) => {
  const w = await world({ sessions: [sessions()[0]], person: 1 });
  t.after(w.done);
  const sleep = w.deps.sleep;
  w.deps.sleep = async (ms) => { if (ms === 10000) w.procs = [{ pid: 200, ppid: 1, command: `${BUNDLE}/Contents/MacOS/fake` }]; else await sleep(ms); };
  const r = await restart(w.opts, w.deps, () => {});
  assert.equal(r.failed.stage, 'quit');
  assert.match(r.failed.why, /restarted or closed while this restart waited/);
  assert.equal(w.hk.filter((s) => s === 'do menu').length, 1);
  assert.equal(w.procs[0].pid, 200);
  assert.equal(w.app.received.length, 1, 'the replacement must not receive a cancellation for the old app');
});

test('restart: a quit confirmation with a Quit button is answered through hackamore', { skip }, async () => {
  const w = await world({ sessions: sessions(), stubborn: true });
  const log = [];
  const hk = w.deps.hk;
  let up = false;
  w.deps.hk = async (a) => {
    if (a[0] === 'ls') return { code: 0, json: { actions: [{ name: 'menu', input: { properties: { item: { enum: ['App > Quit Fake'] } } } }], state: { elements: up ? [{ role: 'button', label: 'Cancel', ref: 'button[Cancel]' }, { role: 'button', label: 'Quit', ref: 'button[Quit]' }] : [] } } };
    if (a[1] === 'menu') { up = true; return { code: 0, json: {} }; }
    if (a[1] === 'click') { w.clicked = JSON.parse(a[2]); w.procs = []; return { code: 0, json: {} }; }
    return hk(a);
  };
  w.opts.t.dialog = 30;
  w.opts.t.quit = 3000;
  const r = await restart(w.opts, w.deps, (m) => log.push(m));
  await w.done();
  assert.equal(r.ok, true, JSON.stringify(r.failed));
  assert.deepEqual(w.clicked, { element: 'button[Quit]', app: 'Fake Copilot' });
  assert.deepEqual(w.kills, [], 'answered, so nothing was signalled');
  assert.ok(log.some((l) => /the app asked to confirm the quit; answered it/.test(l)));
});

test('readState: --status reports a run in progress from status.json, not the previous run\'s report', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-state-'));
  const put = (f, o) => fs.writeFileSync(path.join(dir, f), typeof o === 'string' ? o : JSON.stringify(o));
  assert.equal(readState(dir).state, 'none');
  assert.match(renderState(readState(dir)), /no restart has run on this Mac yet/);
  put('last.json', { ok: true, started_at: '2026-11-13T10:00:00.000Z', steps: [{ step: 'snapshot {"n":1}' }], resume: [] });
  put('status.json', { started: '2026-11-14T19:49:26.576Z', updated: '2026-11-14T19:51:01.000Z', state: 'running', step: 'quit sent' });
  put('run-2026-11-14T19-49-26-146Z.log', 'a\nb\nquit sent {"method":"menu"}\n');
  const now = Date.parse('2026-11-14T19:51:31.000Z');
  const s = readState(dir, now);
  assert.deepEqual([s.state, s.step, s.started, s.age_s, s.result], ['running', 'quit sent', '2026-11-14T19:49:26.576Z', 30, null]);
  const text = renderState(s);
  assert.match(text, /^restart-copilot RUNNING: quit sent\n  started 2026-11-14T19:49:26.576Z, last step 30 s ago/);
  assert.match(text, /run-2026-11-14T19-49-26-146Z\.log/);
  assert.match(text, /quit sent \{"method":"menu"\}/);
  assert.equal(readState(dir, now + 3600000, 0).stale, true, 'a running job with no step for an hour is flagged');
  // The Mac restarted under it: that is how it ended, and an older run's log is not shown as its own.
  put('status.json', { started: '2026-11-15T10:00:00.000Z', updated: '2026-11-15T10:12:00.000Z', state: 'running', step: 'settle ended' });
  const gone = renderState(readState(dir, Date.parse('2026-11-15T11:00:00Z'), Date.parse('2026-11-15T10:18:27Z')));
  assert.match(gone, /^restart-copilot ENDED: the Mac restarted at 2026-11-15T10:18:27\.000Z, after "settle ended"/);
  assert.doesNotMatch(gone, /may have died|log:|quit sent/);
  put('status.json', { started: '2026-11-14T19:49:26.576Z', updated: '2026-11-14T19:51:01.000Z', state: 'running', step: 'quit sent' });
  assert.equal(runInProgress(dir, now).step, 'quit sent', 'a second restart must not start over a running one');
  assert.equal(runInProgress(dir, now + 3600000), null, 'a dead job does not block a new one');
  put('last.json', { ok: false, started_at: '2026-11-14T19:49:26.700Z', failed: { stage: 'quit', why: 'x' }, steps: [{ step: 'snapshot {}' }, { step: 'FAILED at quit {}' }], resume: [] });
  put('status.json', { started: '2026-11-14T19:49:26.576Z', updated: '2026-11-14T19:53:16.000Z', state: 'failed', step: 'failed at quit', failed: { stage: 'quit', why: 'x' } });
  const f = readState(dir, now);
  assert.equal(f.state, 'failed');
  assert.match(renderState(f), /FAILED: failed at quit[\s\S]*failed at quit: x[\s\S]*steps: snapshot → FAILED at quit/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('resumeOnly: a stale running flag is left alone unless explicitly named or owed, and the watcher records why', { skip }, async (t) => {
  const w = await world({ sessions: [A, B, C, D].map((id) => ({ id, running: true, events: FINISHED })) });
  t.after(w.done);
  w.startedAt = Date.now() - 300000;
  w.deps.owed.set([C], 'an earlier recovery');
  const size = w.deps.historySize;
  w.deps.historySize = (id) => id === D ? 600 * 1024 * 1024 : size(id);
  const opts = { ...w.opts, also: [B.slice(0, 8), D] };
  const dry = await resumeOnly({ ...opts, dry_run: true }, w.deps);
  assert.deepEqual(w.app.received, []);
  assert.deepEqual(dry.held.map((s) => s.id), [D]);
  const lines = [];
  let passes = 0;
  await watch(opts, w.deps, (line) => lines.push(line), { every: 1, stop: () => passes++ > 0 });
  assert.deepEqual(w.app.received.map((m) => m.id).sort(), [B, C]);
  const status = readState(w.state);
  assert.deepEqual(status.resumer.left_alone.map((s) => s.id), [A]);
  assert.match(renderState(status), /resumed 2.*left alone: 1[\s\S]*aaaaaaaa.*last turn finished/);
  assert.match(lines.at(-1), /resumed 2.*left alone: 1/);
  assert.deepEqual(dry.resume.map((s) => [s.id, s.check_finished]), [[A, true], [B, false], [C, false]]);
});

test('resumeOnly and restart: a held history stays owed and counts once when another session resumes', { skip }, async (t) => {
  for (const run of [resumeOnly, restart]) {
    const w = await world({ sessions: [A, B].map((id) => ({ id, events: FINISHED })) });
    t.after(w.done);
    w.startedAt = Date.now() - 300000;
    w.deps.owed.set([A, B], 'an earlier recovery');
    const size = w.deps.historySize;
    w.deps.historySize = (id) => id === A ? 600 * 1024 * 1024 : size(id);
    const lines = [];
    const r = await run(w.opts, w.deps, (line) => lines.push(line));
    assert.deepEqual(w.app.received.map((m) => m.id), [B]);
    assert.deepEqual(w.deps.owed.get(), [A]);
    assert.equal(r.ok, false);
    assert.deepEqual([r.resume_summary.resumed, r.resume_summary.held, r.resume_summary.not_resumed], [1, 1, 0], run.name);
    assert.deepEqual(r.held.map((s) => s.id), [A]);
    assert.deepEqual(r.left_alone, []);
    assert.match(lines.at(-1), /resumed 1; held: 1/);
    if (run === restart) {
      assert.match(r.resume.find((s) => s.id === A).outcome, /^NOT RESUMED .*over the cap/);
      w.deps.lastWrite(r);
      const status = renderState(readState(w.state));
      assert.match(status, /aaaaaaaa: held: .*over the .*cap/);
      assert.doesNotMatch(status, /not resumed: aaaaaaaa|aaaaaaaa.*NOT RESUMED/);
    } else assert.deepEqual(r.resume.map((s) => s.id), [B]);
  }
});

test('resumeOnly: resumes what was working when the app stopped, once per app process, and never over a running restart job', { skip }, async () => {
  const w = await world({ sessions: sessions() });
  w.startedAt = Date.now() - 300000;
  let marked = null, running = false;
  w.deps.generation = { get: () => marked, set: (k) => { marked = k; } };
  w.deps.restartState = () => (running ? { state: 'running', updated: new Date().toISOString() } : null);
  const t = { ...w.opts, t: { ...w.opts.t, grace: 0 } };
  const dry = await resumeOnly({ ...t, dry_run: true }, w.deps);
  assert.deepEqual(dry.resume.map((x) => x.id), [A, C]);
  assert.equal(marked, null, 'a dry run marks nothing');
  running = true;
  assert.equal((await resumeOnly(t, w.deps)).skipped, 'a restart is running');
  assert.equal(w.app.received.length, 0);
  running = false;
  const r = await resumeOnly(t, w.deps);
  assert.equal(r.ok, true, JSON.stringify(r.resume));
  assert.deepEqual(r.resume.map((x) => [x.id, x.outcome]).sort(), [[A, 'resumed'], [C, 'resumed']]);
  assert.match(w.app.received.find((m) => m.id === A).prompt, /^The app was restarted at \d\d:\d\d/);
  assert.equal((await resumeOnly(t, w.deps)).skipped, 'already resumed');
  assert.equal(w.app.received.filter((m) => m.id === A).length, 1, 'a second pass sends nothing');
  const w2 = await world({ sessions: sessions() });
  w2.procs = [];
  assert.equal((await resumeOnly(w2.opts, w2.deps)).skipped, 'app not running');
  await w.done(); await w2.done();
});

test('watch: opens a closed app once per login, then resumes the sessions of each new app process', { skip }, async () => {
  const w = await world({ sessions: sessions() });
  w.procs = [];
  let marked = null, claims = 1;
  w.deps.generation = { get: () => marked, set: (k) => { marked = k; } };
  w.deps.loginClaim = () => claims-- > 0;
  const log = [];
  let laps = 0;
  const opts = { ...w.opts, open_at_login: true, t: { ...w.opts.t, grace: 0 } };
  await watch(opts, w.deps, (m) => log.push(m), { every: 1, stop: () => laps++ >= 40 || w.app.received.some((m) => m.id === C && /restarted at/.test(m.prompt)) });
  assert.equal(w.opens, 1);
  assert.ok(log.some((l) => /was closed at login: opened it in the background/.test(l)));
  assert.deepEqual([...new Set(w.app.received.filter((m) => /restarted at/.test(m.prompt)).map((m) => m.id))].sort(), [A, C]);
  w.procs = [];
  await watch(opts, w.deps, () => {}, { every: 1, stop: () => laps++ >= 45 });
  assert.equal(w.opens, 1, 'the second start in the same login opens nothing');
  await w.done();
});

test('readSkipConfig: a skip list that a bad file cannot break', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-skip-'));
  const f = path.join(dir, 'restart-copilot.json'), warns = [];
  assert.deepEqual(readSkipConfig(f, (m) => warns.push(m)), [], 'no file, no skips, no complaint');
  fs.writeFileSync(f, JSON.stringify({ skip: ['6f222445-5e74-4655-a24c-e9a24305edff', 'short'] }));
  assert.deepEqual(readSkipConfig(f, (m) => warns.push(m)), ['6f222445-5e74-4655-a24c-e9a24305edff']);
  assert.equal(warns.length, 1, 'an entry under 8 characters is named and ignored');
  fs.writeFileSync(f, '{ not json');
  assert.deepEqual(readSkipConfig(f, (m) => warns.push(m)), []);
  assert.match(warns.at(-1), /is not valid JSON/);
  assert.match(configPath('/h'), /\/h\/\.config\/housesitter\/restart-copilot\.json$/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the skip list file is shared by the crash resume and the planned restart, and a session idle for over 24 h is never resumed', { skip }, async () => {
  const OLD = 'eeeeeeee-0000-4000-8000-000000000005';
  const w = await world({ sessions: [...sessions(), { id: OLD, title: 'old crash, flagged running', running: true, interrupted: true, ageMs: 30 * 3600000, events: MID_TURN }] });
  w.startedAt = Date.now() - 300000;
  const t = { ...w.opts, t: { ...w.opts.t, grace: 0 } };
  assert.deepEqual((await resumeOnly({ ...t, dry_run: true }, w.deps)).resume.map((x) => x.id), [A, C], 'the 30 h old session is not resumed although the app still marks it running');
  assert.deepEqual((await plan(t, w.deps)).resume.map((x) => x.id), [A, C]);
  fs.writeFileSync(path.join(w.home, 'restart-copilot.json'), JSON.stringify({ skip: [A.slice(0, 8)] }));
  assert.deepEqual((await resumeOnly({ ...t, dry_run: true, also: [A] }, w.deps)).resume.map((x) => x.id), [C], 'the file is read at each pass, and --also cannot bring a skipped session back');
  assert.deepEqual((await plan(t, w.deps)).resume.map((x) => x.id), [C], 'the planned restart reads the same file');
  const r = await resumeOnly({ ...t, skip: [C.slice(0, 8)] }, w.deps);
  assert.deepEqual(r.resume, [], 'the file and --skip add up');
  assert.deepEqual(w.app.received, []);
  assert.ok(fs.existsSync(path.join(w.state, 'resumed.json')), 'the pretend Mac keeps its state in its own folder');
  await w.done();
});

test('resume: sends go out concurrently up to a small limit, a failed send is retried after a pause, and a session that still fails is named with its reason', { skip }, async (t) => {
  const ids = Array.from({ length: 6 }, (_, i) => `1000000${i}-0000-4000-8000-00000000000${i}`);
  const [FLAKY, DEAD] = [ids[1], ids[2]];
  const w = await world({ sessions: ids.map((id, i) => ({ id, title: `s${i}`, mode: 'autopilot', events: MID_TURN })) });
  t.after(w.done);
  // Each send has its own SQLite lookup. Hold the first send until another reaches the socket.
  const pair = Promise.withResolvers();
  let live = 0, peak = 0;
  const failures = new Map([[FLAKY, 1], [DEAD, 99]]);
  const sleeps = [];
  const exchange = w.deps.exchange;
  w.deps.sleep = async (ms) => { sleeps.push(ms); await new Promise((r) => setTimeout(r, 1)); };
  w.deps.exchange = async (messages, o) => {
    const id = messages[0]?.session_id;
    if (id && /restarted at/.test(messages[0].prompt) && failures.get(id) > 0) { failures.set(id, failures.get(id) - 1); return [{ type: 'socket_error' }]; }
    if (!/restarted at/.test(messages[0]?.prompt || '')) return exchange(messages, o);
    live++; peak = Math.max(peak, live);
    if (live === 2) pair.resolve();
    const deadline = setTimeout(() => pair.reject(new Error('no second resume send reached the socket')), 10000);
    try {
      await pair.promise;
      return await exchange(messages, o);
    } finally { clearTimeout(deadline); live--; }
  };
  const log = [];
  // A stalled runner must not outlast the wait for a turn: that would resend, and count one more try.
  const timing = { ...w.opts.t, grace: 0, retry: 60000, concurrency: 3, tries: 3, backoff: [111, 222] };
  const res = await restart({ ...w.opts, t: timing }, w.deps, (m) => log.push(m));
  assert.ok(peak > 1 && peak <= 3, `peak in flight ${peak}`);
  assert.equal(res.resume.find((x) => x.id === FLAKY).tries, 2);
  assert.ok(sleeps.includes(111) && sleeps.includes(222), `backoff between tries: ${sleeps}`);
  assert.match(res.resume.find((x) => x.id === DEAD).outcome, /^NOT RESUMED after 3 tries \(socket_error: the app's socket refused or dropped the connection\)/);
  assert.equal(res.ok, false);
  assert.ok(log.some((l) => /^NOT RESUMED: 1 of 6 session\(s\): 10000002 "s2": NOT RESUMED after 3 tries \(socket_error/.test(l)), log.join('\n'));
});

test('installKeeper writes the launch agent for the resume watcher and loads it', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-keeper-'));
  const calls = [];
  const fixture = { home, uid: 501, held: [], launchctl: async ([op]) => { calls.push(op); return { code: 0, stdout: '', stderr: '' }; } };
  const r = await installKeeper({ ...fixture, node: '/n/node', bin: '/h/bin/housesitter.mjs', env: { HOME: home } });
  const text = fs.readFileSync(r.plist, 'utf8');
  assert.equal(r.ok, true);
  assert.match(text, new RegExp(`<string>${KEEPER_LABEL}</string>`));
  assert.match(text, /<string>\/n\/node<\/string>\s*<string>\/h\/bin\/housesitter\.mjs<\/string>\s*<string>restart-copilot<\/string>\s*<string>--resume-only<\/string>\s*<string>--watch<\/string>\s*<string>--open-at-login<\/string>/);
  assert.match(text, /<key>RunAtLoad<\/key><true\/>[\s\S]*<key>KeepAlive<\/key><true\/>/);
  assert.deepEqual(calls, ['print-disabled', 'bootout', 'bootstrap']);
  assert.match(text, /<string>Interactive<\/string>/);
  calls.length = 0;
  await installKeeper({ ...fixture, node: '/n', bin: '/b', uid: 1, before: async () => calls.push('before') });
  assert.deepEqual(calls, ['print-disabled', 'before', 'bootout', 'bootstrap'], 'the app that is already up is marked before the agent can see it');
  calls.length = 0;
  assert.equal((await installKeeper({ ...fixture, node: '/n/node', bin: '/b', dry: true })).dry_run, true);
  assert.deepEqual(calls, ['print-disabled']);
  fs.rmSync(home, { recursive: true, force: true });
});

test('resumeOnly dry run reports what the real run would do: oversized sessions held, unknown ones gone, stale owed entries dropped', { skip }, async () => {
  const w = await world({ sessions: sessions() });
  w.startedAt = Date.now() - 300000;
  const ghost = 'eeeeeeee-0000-4000-8000-000000000005';
  w.deps.generation = { get: () => null, set: () => {} };
  w.deps.restartState = () => null;
  w.deps.historySize = (id) => (id === A ? 600 * 1024 * 1024 : 10);
  w.deps.owed = { get: () => [A, B, D, ghost], set: () => {}, clear: () => {} };
  const realHistory = w.deps.history;
  w.deps.history = (id) => (id === D ? { lines: [JSON.stringify({ type: 'assistant.turn_start', data: {}, timestamp: new Date().toISOString() })], mtime: Date.now() } : realHistory(id));
  const t = { ...w.opts, t: { ...w.opts.t, grace: 0 } };
  const dry = await resumeOnly({ ...t, dry_run: true }, w.deps);
  assert.deepEqual(dry.held.map((h) => h.id), [A], 'an over-cap history is held');
  assert.deepEqual(dry.resume.map((x) => x.id).sort(), [B, C].sort(), 'owed B and working C; D took a turn since, the ghost is gone');
  assert.deepEqual(dry.gone, []);
  const real = await resumeOnly(t, w.deps);
  assert.deepEqual(real.resume.map((x) => x.id).sort(), dry.resume.map((x) => x.id).sort(), 'the real run does exactly what the dry run said');
  assert.ok(!w.app.received.some((m) => m.id === A || m.id === D || m.id === ghost));
  await w.done();
});

// A release lives under ~/Library/Application Support, so every path the restart runs holds a space.
test('hackamore: a path with a space is one program, as a path, an array, or the JSON the detached job gets', async () => {
  const { hackamoreArgv, realDeps } = await import('../src/copilot-app.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs space '));
  const tool = path.join(dir, 'hackamore.mjs');
  fs.writeFileSync(tool, '#!/usr/bin/env node\nconsole.log(JSON.stringify({ args: process.argv.slice(2) }));\n', { mode: 0o755 });
  assert.deepEqual(hackamoreArgv(tool), [tool]);
  assert.deepEqual(hackamoreArgv(JSON.stringify([process.execPath, tool])), [process.execPath, tool]);
  assert.deepEqual(hackamoreArgv('npx hackamore'), ['npx', 'hackamore']);
  for (const given of [tool, [process.execPath, tool], JSON.stringify([process.execPath, tool])]) {
    const deps = realDeps({ hackamore: given, state: dir });
    const r = await deps.hk(['ls', 'GitHub Copilot']);
    assert.equal(r.code, 0, r.text);
    assert.deepEqual(r.json.args, ['ls', 'GitHub Copilot']);
    // the detached job is handed JSON, which reads back to the same argv
    assert.deepEqual(hackamoreArgv(JSON.stringify(deps.hackamore)), deps.hackamore);
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

test('clearDeadScratch removes the folders of dead pids, checks life right before each, and never touches a live one or a stranger', () => {
  const names = ['agency-plugin-aaa.p100', 'agency-plugin-bbb.p200', 'agency-plugin-ccc.p300', 'notes'];
  const removed = [];
  const alive = new Set([200]);
  const checks = [];
  const deps = {
    scratch: { list: () => names.map((name) => ({ dir: `/s/${name}`, name })), remove: (dir) => removed.push(dir) },
    alive: (pid) => { checks.push(pid); if (pid === 300) alive.add(300); return alive.has(pid); },
  };
  assert.deepEqual(clearDeadScratch(deps), { removed: 1, kept: 2 });
  assert.deepEqual(removed, ['/s/agency-plugin-aaa.p100']);
  assert.deepEqual(clearDeadScratch({}), { removed: 0, kept: 0 });
});

test('realDeps lists the scratch folders under the home it was given', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'scratch-'));
  try {
    const root = path.join(home, '.local', 'agency', 'plugins', 'sessions');
    fs.mkdirSync(path.join(root, 'agency-plugin-x.p999999'), { recursive: true });
    const d = realDeps({ home, state: path.join(home, 'state'), config: path.join(home, 'c.json') });
    assert.equal(clearDeadScratch(d).removed, 1);
    assert.equal(fs.readdirSync(root).length, 0);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('stopped: a job stopped by hand keeps its start time and the sessions it asked, and says whether the app was touched', async () => {
  const seen = [];
  const deps = { now: () => Date.parse('2026-11-25T07:16:21Z'), status: (o) => seen.push(o) };
  const before = await stopped({ sig: 'SIGTERM', run: { started: '2026-11-25T07:04:21.000Z', asked: [A, B] }, deps });
  assert.equal(before.started, '2026-11-25T07:04:21.000Z', 'the start time is not overwritten with the stop time');
  assert.deepEqual(before.asked, [A, B]);
  assert.match(before.failed.why, /before it quit the app/);
  assert.deepEqual(before.told_to_carry_on, []);
  assert.doesNotMatch(before.failed.why, /were told to carry on/);
  const after = await stopped({ sig: 'SIGTERM', run: { started: 'x', asked: [A], quitting: true }, deps });
  assert.match(after.failed.why, /after it sent the quit/);
  assert.equal(after.told_to_carry_on, undefined, 'after the quit nobody is told to carry on');
  assert.equal(seen.length, 2);
});
