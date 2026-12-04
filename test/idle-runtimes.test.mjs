import test from 'node:test';
import assert from 'node:assert/strict';
import { parseRuntimes, plan, settings, pass, planHosts } from '../src/idle-runtimes.mjs';

const H = 3_600_000;
const NOW = Date.parse('2026-12-01T08:00:00Z');
const A = 'aaaaaaaa-0000-4000-8000-000000000001';
const B = 'bbbbbbbb-0000-4000-8000-000000000002';
const C = 'cccccccc-0000-4000-8000-000000000003';
const s = settings({});

// A runtime (pid) with an agency wrapper above it and one MCP server per hosted session under it.
const tree = (pid, ids, rssKb = 300 * 1024) => [
  `${pid - 1} 979 1000 /Users/a/.local/bin/agency copilot --server`,
  `${pid} ${pid - 1} ${rssKb} /Users/a/.copilot/pkg/copilot-runtime --server --stdio HOME=/Users/a`,
  ...ids.map((id, i) => `${pid + 10 + i} ${pid} 50000 node mcp-server.js COPILOT_AGENT_SESSION_ID=${id} PATH=/usr/bin`),
].join('\n');

const ev = (type, data = {}) => JSON.stringify({ type, data, timestamp: '2026-11-30T10:00:00Z' });
const between = [ev('session.start'), ev('assistant.turn_start'), ev('assistant.turn_end')];

function deps({ ps, rows, autos = [], hist = {}, killed = [], state = null, pressure = 1 }) {
  return {
    now: () => NOW,
    pressure: () => pressure,
    self: () => 4242,
    ps: () => ps,
    sessions: () => rows,
    automations: () => autos,
    history: (id) => hist[id] ?? { mtime: NOW - 20 * H, lines: between },
    kill: (pid) => { killed.push(pid); return true; },
    readState: () => state,
    writeState: () => {},
    cfg: () => ({}),
  };
}
const row = (id, o = {}) => ({ id, archived: 0, running: 0, loc: 'local', ...o });

test('parseRuntimes finds each runtime and the sessions under it, through wrappers', () => {
  const text = [tree(100, [A]), tree(200, [B, C]), '300 1 1000 /Users/a/.copilot/pkg/copilot-runtime --server', '301 300 1 node x'].join('\n');
  const { runtimes } = parseRuntimes(text);
  const by = Object.fromEntries(runtimes.map((r) => [r.pid, r.sessions.sort()]));
  assert.deepEqual(by, { 100: [A], 200: [B, C], 300: [] });
  assert.equal(runtimes.find((r) => r.pid === 100).rssMb, 300);
});

test('a runtime whose session has been idle over 12 h, between turns and unscheduled, is stopped', async () => {
  const killed = [];
  const r = await pass({}, deps({ ps: tree(100, [A]), rows: [row(A)], killed }));
  assert.deepEqual(killed, [100]);
  assert.equal(r.action, 'stopped');
  assert.equal(r.stopped[0].idle_h, 20);
});

test('each check holds the runtime', async () => {
  const cases = {
    'active 11 h ago': { hist: { [A]: { mtime: NOW - 11 * H, lines: between } } },
    'ask_user open': { hist: { [A]: { mtime: NOW - 20 * H, lines: [...between, ev('tool.execution_start', { toolCallId: 't1', toolName: 'ask_user' })] } } },
    'plan approval open': { hist: { [A]: { mtime: NOW - 20 * H, lines: [...between, ev('exit_plan_mode.requested', { requestId: 'r1' })] } } },
    'tool in flight': { hist: { [A]: { mtime: NOW - 20 * H, lines: [...between, ev('tool.execution_start', { toolCallId: 't2', toolName: 'bash' })] } } },
    'automation it runs': { autos: [{ session_id: A, owner_session_id: null }] },
    'automation it owns': { autos: [{ session_id: C, owner_session_id: A }] },
    'automations unreadable': { autos: null },
    'marked running': { rows: [row(A, { running: 1 })] },
    remote: { rows: [row(A, { loc: 'cloud' })] },
    'not in the database': { rows: [] },
    'history unreadable': { hist: { [A]: null } },
  };
  for (const [name, o] of Object.entries(cases)) {
    const killed = [];
    const d = deps({ ps: tree(100, [A]), rows: o.rows ?? [row(A)], hist: o.hist, killed });
    if ('autos' in o) d.automations = () => o.autos;
    if (o.hist && o.hist[A] === null) d.history = () => null;
    await pass({}, d);
    assert.deepEqual(killed, [], name);
  }
});

test('a shared runtime goes only when every hosted session qualifies; archived ones do not hold it', () => {
  const runtimes = [{ pid: 200, rssMb: 400, sessions: [A, B] }];
  const info = (busyB, archB) => (id) => ({ row: { archived: id === B && archB, running: false, remote: false }, hist: { mtime: NOW - (id === B && busyB ? 1 : 20) * H, open: { waits: [], tools: [] }, background: [] }, automation: false });
  assert.equal(plan({ runtimes, infoOf: info(true, false), now: NOW, s }).stop.length, 0);
  assert.equal(plan({ runtimes, infoOf: info(true, true), now: NOW, s }).stop.length, 1);
});

test('the runtime above this process, one with no known session, and the per-pass cap', () => {
  const info = () => ({ row: { archived: false, running: false, remote: false }, hist: { mtime: NOW - 20 * H, open: { waits: [], tools: [] }, background: [] }, automation: false });
  const own = plan({ runtimes: [{ pid: 1, rssMb: 1, sessions: [A] }], infoOf: info, now: NOW, s, protectedPids: new Set([1]) });
  assert.equal(own.stop.length, 0);
  assert.equal(plan({ runtimes: [{ pid: 2, rssMb: 1, sessions: [] }], infoOf: info, now: NOW, s }).stop.length, 0);
  const many = Array.from({ length: 15 }, (_, i) => ({ pid: 10 + i, rssMb: i, sessions: [A] }));
  const p = plan({ runtimes: many, infoOf: info, now: NOW, s });
  assert.equal(p.stop.length, 10);
  assert.equal(p.stop[0].pid, 24);
});

test('a dry run stops nothing; the pass waits its interval; config turns it off or changes the hours', async () => {
  const killed = [];
  const dry = await pass({ dry_run: true }, deps({ ps: tree(100, [A]), rows: [row(A)], killed }));
  assert.equal(dry.stopped[0].dry, true);
  assert.deepEqual(killed, []);
  const early = await pass({}, deps({ ps: tree(100, [A]), rows: [row(A)], killed, state: { at: new Date(NOW - 5 * 60_000).toISOString() } }));
  assert.equal(early.action, 'not-due');
  const off = deps({ ps: tree(100, [A]), rows: [row(A)], killed });
  off.cfg = () => ({ idle_runtimes: { enabled: false } });
  assert.equal((await pass({}, off)).action, 'disabled');
  const longer = deps({ ps: tree(100, [A]), rows: [row(A)], killed });
  longer.cfg = () => ({ idle_runtimes: { idle_hours: 24 } });
  await pass({}, longer);
  assert.deepEqual(killed, []);
});

test('an unreadable process list or database stops nothing', async () => {
  const killed = [];
  assert.equal((await pass({}, deps({ ps: null, rows: [row(A)], killed }))).action, 'unreadable');
  assert.equal((await pass({}, deps({ ps: tree(100, [A]), rows: null, killed }))).action, 'unreadable');
  assert.deepEqual(killed, []);
});

test('under memory pressure a runtime idle over 2 h goes; without pressure, unreadable pressure or the setting off it stays', async () => {
  const idle3h = { [A]: { mtime: NOW - 3 * H, lines: between } };
  const idle1h = { [A]: { mtime: NOW - 1 * H, lines: between } };
  const run = async (o, cfg) => {
    const killed = [];
    const d = deps({ ps: tree(100, [A]), rows: [row(A)], killed, ...o });
    if (cfg) d.cfg = () => cfg;
    const r = await pass({}, d);
    return { killed, r };
  };
  const pressed = await run({ hist: idle3h, pressure: 2 });
  assert.deepEqual(pressed.killed, [100]);
  assert.equal(pressed.r.idle_hours, 2);
  assert.deepEqual((await run({ hist: idle1h, pressure: 4 })).killed, [], 'active within 2 h');
  assert.deepEqual((await run({ hist: idle3h, pressure: 1 })).killed, [], 'normal pressure');
  assert.deepEqual((await run({ hist: idle3h, pressure: null })).killed, [], 'pressure unreadable');
  assert.deepEqual((await run({ hist: idle3h, pressure: 2 }, { idle_runtimes: { pressure_idle_hours: null } })).killed, [], 'setting off');
  const waiting = { [A]: { mtime: NOW - 3 * H, lines: [...between, ev('tool.execution_start', { toolCallId: 't1', toolName: 'ask_user' })] } };
  assert.deepEqual((await run({ hist: waiting, pressure: 2 })).killed, [], 'the other checks still hold');
});

test('extension hosts of archived sessions older than an hour are ended on a shared runtime; live, unknown and young ones stay', async () => {
  const host = (pid, id) => `${pid} 100 40000 /x/copilot extension_bootstrap.mjs COPILOT_AGENT_SESSION_ID=${id} PATH=/usr/bin`;
  const ps = [tree(100, [A, B]), host(501, B), host(502, B), host(503, A), host(504, C), host(505, B)].join('\n');
  const ages = new Map([[501, 5 * H], [502, 90 * 60_000], [503, 50 * H], [504, 50 * H], [505, 10 * 60_000]]);
  assert.equal(parseRuntimes(ps).hosts.length, 5);
  const killedHosts = [];
  const d = deps({ ps, rows: [row(A), row(B, { archived: 1 })], hist: { [A]: { mtime: NOW - H, lines: between } } });
  d.ages = () => ages;
  d.killHost = (pid) => { killedHosts.push(pid); return true; };
  const dry = await pass({ dry_run: true }, d);
  assert.equal(dry.hosts_ended, 2);
  assert.deepEqual(killedHosts, []);
  const out = await pass({}, d);
  assert.deepEqual(killedHosts.sort(), [501, 502]);
  assert.equal(out.hosts_ended, 2);
  assert.deepEqual(planHosts({ hosts: [], ageOf: () => 1, rowOf: () => null, s }), []);
});

test('an extension host is matched to the last SESSION_ID in its environment, not its undashed agent id', () => {
  const ps = `501 100 40000 /x/copilot extension_bootstrap.mjs SESSION_ID=${C} COPILOT_AGENT_SESSION_ID=489a2e0466014bf5585babda3c420dc0 PATH=/usr/bin SESSION_ID=${B}`;
  assert.deepEqual(parseRuntimes(ps).hosts.map((h) => h.id), [B]);
  assert.deepEqual(parseRuntimes('502 100 40000 /x/copilot extension_bootstrap.mjs COPILOT_AGENT_SESSION_ID=489a2e0466014bf5585babda3c420dc0').hosts, []);
});
