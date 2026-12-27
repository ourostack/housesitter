// The fleet view: one row per Mac from the health records in the fleet gist, with what is wrong with each.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SWAP_MAX_PCT, beatsFromGist, fleetRows, parseSwapUsage, problems, readFleet, renderFleet, sampleHostHealth, summarizeCopilotProcesses } from '../src/fleet.mjs';

const BIN = fileURLToPath(new URL('../bin/housesitter.mjs', import.meta.url));
const scratchRoot = process.env.TMPDIR; // the sandbox setup.mjs removes
const scratch = fs.mkdtempSync(path.join(scratchRoot, 'fleet-'));

const NOW = Date.parse('2026-11-14T20:00:00Z');
const rec = (machine, at, extra = {}) => ({ machine, at, uptime_min: 600, disk: { free_gb: 300 }, power: { caffeinate: true }, hub: { connected: true }, tokens: { az: true, gh_personal: true }, net: { default_if: 'en0' }, alerts: [], usb: { missing: [] }, thermal: { speed_limit: null, warning: false }, ...extra });
const gist = (files) => ({ files: Object.fromEntries(Object.entries(files).map(([name, content]) => [name, { content: typeof content === 'string' ? content : JSON.stringify(content) }])) });

test('a healthy record has no problems, and every kind of trouble is named', () => {
  assert.deepEqual(problems(rec('a', '2026-11-14T19:59:00Z')), []);
  const sick = rec('mini', '2026-11-14T19:59:00Z', {
    panic: { this_boot: true, latest: 'panic-1.ips' }, hub: { connected: false }, drains: [{ name: 'issues', ok: false, loaded: false }, { name: 'prs', ok: false, loaded: true, detectors: 2 }],
    disk: { free_gb: 12 }, power: { caffeinate: false }, thermal: { speed_limit: 60 }, tokens: { az: false, gh_personal: false },
    usb: { missing: [{ name: 'Webcam', why: ['not on USB'] }, { name: 'Mic', why: [] }] }, net: { default_if: null }, alerts: [{ owner: 'SecurityAgent' }],
  });
  const text = problems(sick, { alwaysOn: ['mini'] }).join('\n');
  for (const part of ['kernel panic (panic-1.ips)', 'agent hub not connected', 'drain issues: not loaded', 'drain prs: 2 detectors', 'disk 12 GB free, below 20 GB', 'no caffeinate assertion', 'CPU speed limit 60%', 'az is signed out', 'gh is signed out', '2 USB devices missing: Webcam (not on USB); Mic', 'no network route', '1 system alert waiting']) assert.match(text, new RegExp(part.replace(/[()]/g, '\\$&')), part);
  assert.equal(problems(sick, { diskFloorGb: 10 }).some((p) => p.startsWith('disk')), false, 'the floor is a setting');
  assert.equal(problems(sick).some((p) => p.includes('caffeinate')), false, 'only a Mac named as always-on must stay awake');
});

test('only health records count, and a stale or timeless one is a problem of its own', () => {
  const beats = beatsFromGist(gist({
    'mini.json': rec('mini', '2026-11-14T19:50:00Z'), 'laptop.json': rec('laptop', '2026-11-13T19:00:00Z'), 'bad.json': '{half', 'README.md': 'notes',
    'mini.quota.txt': 'quota', 'housesitter.agent.json': { status: 'ok' }, 'odd.json': rec('odd', 'not a time'),
  }));
  assert.deepEqual(Object.keys(beats).sort(), ['laptop', 'mini', 'odd']);
  const rows = fleetRows(beats, { now: NOW });
  assert.deepEqual(rows.map((r) => [r.name, r.age_min, r.stale, r.healthy]), [['laptop', 1500, true, false], ['mini', 10, false, true], ['odd', null, true, false]]);
  assert.match(rows[0].issues[0], /last record 1500 min old/);
  assert.match(rows[2].issues[0], /no usable time/);
  assert.equal(fleetRows(beats, { now: NOW, staleMin: 5 }).find((r) => r.name === 'mini').stale, true, 'the stale limit is a setting');
});

test('the text view says healthy, lists accounts and issues, and says when the gist holds nothing', () => {
  const rows = fleetRows(beatsFromGist(gist({ 'mini.json': rec('mini', '2026-11-14T19:50:00Z', { app_accounts: ['a@github.com'], screen: { locked: false, idle_sec: 9 } }), 'laptop.json': rec('laptop', '2026-11-14T19:50:00Z', { hub: { connected: false } }) })), { now: NOW });
  const lines = renderFleet(rows);
  assert.match(lines[0], /^● laptop\s+record 10 min ago/);
  assert.equal(lines[1], '    ⚠ agent hub not connected');
  assert.match(lines[2], /^○ mini\s+record 10 min ago · up 10 h · disk 300 GB free · screen unlocked, idle 9 s/);
  assert.deepEqual(lines.slice(3), ['    app accounts: a@github.com', '    healthy']);
  assert.match(renderFleet([])[0], /No health records/);
});

test('the gist is read with gh\'s token for the configured account and its records are returned', async () => {
  const seen = [];
  const fetchFn = async (url, init) => { seen.push([url, init.headers.Authorization]); return { status: 200, headers: new Headers({ etag: 'e' }), json: async () => gist({ 'mini.json': rec('mini', '2026-11-14T19:50:00Z') }) }; };
  const beats = await readFleet({ gistId: 'abc123', token: 'tok', fetchFn });
  assert.deepEqual(Object.keys(beats), ['mini']);
  assert.deepEqual(seen, [['https://api.github.com/gists/abc123', 'Bearer tok']]);
  await assert.rejects(readFleet({ gistId: 'abc123', token: 'tok', fetchFn: async () => ({ status: 404, headers: new Headers(), json: async () => ({ message: 'Not Found' }) }) }), /HTTP 404: Not Found/);
});

test('housesitter fleet reads a saved gist, exits 1 when anything is wrong, and says how to look further when it cannot read', () => {
  const file = path.join(scratch, 'gist.json');
  fs.writeFileSync(file, JSON.stringify(gist({ 'mini.json': rec('mini', new Date(Date.now() - 60000).toISOString()) })));
  const ok = spawnSync(process.execPath, [BIN, 'fleet', '--from', file], { encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.match(ok.stdout, /○ mini\s+record 1 min ago/);
  const sick = spawnSync(process.execPath, [BIN, 'fleet', '--from', file, '--disk-floor-gb', '999', '--json'], { encoding: 'utf8' });
  assert.equal(sick.status, 1);
  assert.match(JSON.parse(sick.stdout).rows[0].issues[0], /disk 300 GB free, below 999 GB/);
  const missing = spawnSync(process.execPath, [BIN, 'fleet', '--from', path.join(scratch, 'none.json')], { encoding: 'utf8' });
  assert.notEqual(missing.status, 0);
  assert.match(missing.stdout + missing.stderr, /could not read the fleet's health records.*gh auth status.*--from/s);
});

test('fleet --from shows intentional holds without failing, but an unsent alert still fails alongside them', () => {
  const now = Date.now();
  const at = new Date(now - 60000).toISOString();
  const since = new Date(now - 3 * 3600000).toISOString();
  const held = [{ name: 'tool', version: '1.2', newest: '1.4', since, why: 'waiting for approval' }];
  const unsent = { why: 'relay offline', issues: ['update failed', 'retry overdue'] };
  const hold = `    tool held at 1.2 (newest 1.4) since ${since} (3 h ago): waiting for approval`;
  const warning = 'fleet sync alert unsent (relay offline): update failed; retry overdue';
  const file = path.join(scratch, 'sync.json');
  const run = (status, ...args) => {
    const result = spawnSync(process.execPath, [BIN, 'fleet', '--from', file, ...args], { encoding: 'utf8', timeout: 10000 });
    assert.equal(result.status, status, result.stdout + result.stderr);
    return result.stdout;
  };
  fs.writeFileSync(file, JSON.stringify(gist({ 'mini.json': rec('mini', at, { sync: { held, unsent: null } }) })));
  assert.equal(run(0), `○ mini             record 1 min ago · up 10 h · disk 300 GB free\n${hold}\n    healthy\n`);
  const [healthy] = JSON.parse(run(0, '--json')).rows;
  assert.equal(healthy.healthy, true);
  assert.deepEqual(healthy.issues, []);
  assert.deepEqual(healthy.sync, { held: [{ ...held[0], age_min: 180 }], unsent: null });

  fs.writeFileSync(file, JSON.stringify(gist({ 'mini.json': rec('mini', at, { sync: { held, unsent } }) })));
  assert.equal(run(1), `● mini             record 1 min ago · up 10 h · disk 300 GB free\n${hold}\n    ⚠ ${warning}\n`);
  assert.deepEqual(JSON.parse(run(1, '--json')).rows, [
    { ...healthy, healthy: false, issues: [warning], sync: { ...healthy.sync, unsent } },
  ]);
});

test('an unsent sync alert needs no hold or pending issues to be a problem', () => {
  const sync = { unsent: { why: 'relay offline', issues: [] } };
  assert.deepEqual(problems({ sync }), ['fleet sync alert unsent (relay offline)']);
});

test('swap: healthy at or below 90%, flagged strictly above 90%, and rendered cleanly', () => {
  assert.equal(SWAP_MAX_PCT, 90);
  assert.deepEqual(problems(rec('mini', '2026-11-14T19:59:00Z', { swap: { used_gb: 0, total_gb: 0 } })), []);
  assert.deepEqual(problems(rec('mini', '2026-11-14T19:59:00Z', { swap: { used_gb: 9, total_gb: 10 } })), []);
  const over = rec('mini', '2026-11-14T19:59:00Z', { swap: { used_gb: 13.8, total_gb: 14.3 } });
  assert.deepEqual(problems(over), ['swap 13.8/14.3 GB (97%), above 90%']);
  assert.deepEqual(problems(over, { swapMaxPct: 98 }), [], 'swap limit is a setting');
  // Just above 90%: never displays "(90%), above 90%".
  assert.deepEqual(problems(rec('mini', '2026-11-14T19:59:00Z', { swap: { used_gb: 9.04, total_gb: 10 } })), ['swap 9.04/10 GB (90.4%), above 90%']);
  // Alias memory.swap and *_mb inputs work too.
  assert.deepEqual(problems(rec('mini', '2026-11-14T19:59:00Z', { memory: { swap: { used_mb: 14131.2, total_mb: 14643.2 } } })), ['swap 13.8/14.3 GB (97%), above 90%']);
  const rows = fleetRows({ mini: over }, { now: NOW });
  assert.deepEqual(rows[0].swap, { used_gb: 13.8, total_gb: 14.3, pct: 96.5 });
  assert.match(renderFleet(rows)[0], /swap 13\.8\/14\.3 GB \(97%\)/);
  assert.match(renderFleet(rows).join('\n'), /⚠ swap 13\.8\/14\.3 GB \(97%\), above 90%/);
});

test('copilot: a shared runtime with many sessions each holding one MCP set is healthy; duplicate MCP children in one session are flagged', () => {
  const tenSessions = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [
    `00000000-0000-4000-8000-0000000000${String(i + 1).padStart(2, '0')}`,
    { notes: 1, search: 1, files: 1 },
  ]));
  const shared = rec('mini', '2026-11-14T19:59:00Z', {
    copilot: { processes: 45, rss_gb: 2.8, sessions: 10, mcp_by_session: tenSessions },
  });
  assert.deepEqual(problems(shared), []);
  const sharedRows = fleetRows({ mini: shared }, { now: NOW });
  assert.equal(sharedRows[0].healthy, true);
  assert.equal(sharedRows[0].copilot.mb_per_session, 287);
  assert.deepEqual(sharedRows[0].copilot.duplicate_mcp_sessions, []);
  const sharedLines = renderFleet(sharedRows);
  assert.equal(sharedLines[1], '    copilot: 45 procs · 2.8 GB · 10 sessions (~287 MB/session)');
  assert.equal(sharedLines[2], '    healthy');

  const leakingId = 'aaaaaaaa-0000-4000-8000-000000000001';
  const healthyId = 'bbbbbbbb-0000-4000-8000-000000000002';
  const leaky = rec('mini', '2026-11-14T19:59:00Z', {
    copilot: {
      processes: 475, rss_gb: 13.7, sessions: 49, mb_per_session: 280,
      mcp_by_session: {
        [leakingId]: { notes: 3, search: 2, files: 1 },
        [healthyId]: { notes: 1, search: 1, files: 1 },
      },
    },
  });
  assert.deepEqual(problems(leaky), ['session aaaaaaaa has duplicate MCP children: notes×3, search×2']);
  const leakyRows = fleetRows({ mini: leaky }, { now: NOW });
  assert.equal(leakyRows[0].healthy, false);
  assert.equal(leakyRows[0].copilot.mb_per_session, 280, 'explicit mb_per_session is preserved');
  assert.deepEqual(leakyRows[0].copilot.duplicate_mcp_sessions, [{ session: leakingId, servers: { notes: 3, search: 2 } }]);
  const leakyLines = renderFleet(leakyRows);
  assert.equal(leakyLines[1], '    copilot: 475 procs · 13.7 GB · 49 sessions (~280 MB/session)');
  assert.equal(leakyLines[2], '    ⚠ session aaaaaaaa has duplicate MCP children: notes×3, search×2');

  // Many leaking sessions stay concise.
  const many = rec('mini', '2026-11-14T19:59:00Z', {
    copilot: {
      processes: 90, rss_gb: 5.0, sessions: 5,
      mcp_by_session: Object.fromEntries(['s1', 's2', 's3', 's4', 's5'].map((id) => [id, { notes: 2 }])),
    },
  });
  assert.deepEqual(problems(many), [
    'session s1 has duplicate MCP children: notes×2',
    'session s2 has duplicate MCP children: notes×2',
    'session s3 has duplicate MCP children: notes×2',
    '2 more sessions with duplicate MCP children',
  ]);
});

test('older records without swap or copilot stay backward-compatible and render unchanged', () => {
  const old = rec('studio', '2026-11-14T19:55:00Z');
  const rows = fleetRows({ studio: old }, { now: NOW });
  assert.deepEqual(rows, [{
    name: 'studio', age_min: 5, stale: false, healthy: true, uptime_min: 600, disk_free_gb: 300,
    swap: null, copilot: null, screen: null, accounts: [], issues: [],
  }]);
  assert.deepEqual(fleetRows({ studio: { ...old, sync: { held: [], unsent: null } } }, { now: NOW }), rows);
  assert.deepEqual(renderFleet(rows), [
    '○ studio           record 5 min ago · up 10 h · disk 300 GB free',
    '    healthy',
  ]);
});

test('parseSwapUsage parses macOS sysctl vm.swapusage across units and zero swap', () => {
  assert.deepEqual(parseSwapUsage('vm.swapusage: total = 14336.00M  used = 13800.00M  free = 536.00M  (encrypted)'), { used_gb: 13.5, total_gb: 14, pct: 96.3 });
  assert.deepEqual(parseSwapUsage('vm.swapusage: total = 14.30G  used = 13.80G  free = 0.50G'), { used_gb: 13.8, total_gb: 14.3, pct: 96.5 });
  assert.deepEqual(parseSwapUsage('vm.swapusage: total = 0.00M  used = 0.00M  free = 0.00M  (encrypted)'), { used_gb: 0, total_gb: 0, pct: 0 });
  assert.equal(parseSwapUsage(''), null);
  assert.equal(parseSwapUsage('unrelated output'), null);
});

test('summarizeCopilotProcesses separates shared-runtime sessions, distinct plugin scripts, wrappers, shells and extension hosts', () => {
  const S1 = 'aaaaaaaa-0000-4000-8000-000000000001';
  const S2 = 'bbbbbbbb-0000-4000-8000-000000000002';
  const S3 = 'cccccccc-0000-4000-8000-000000000003';
  const healthyPs = [
    // One shared copilot-runtime hosting S1 and S2, each with one full MCP set + 2 extension hosts.
    `100 1 409600 /Users/u/Library/Caches/copilot-sdk/cli/1.0/copilot-runtime --server HOME=/Users/u COPILOT_AGENT_SESSION_ID=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`,
    `101 100 40960 /Applications/GitHub Copilot.app/Contents/Resources/plugins/computer-use/computer-use-mcp COPILOT_AGENT_SESSION_ID=${S1} PATH=/usr/bin`,
    `102 100 40960 /opt/homebrew/bin/node /Users/u/.local/agency/plugins/sessions/agency-plugin-abc.p1/root-4/notes/mcp/bootstrap.cjs COPILOT_AGENT_SESSION_ID=${S1}`,
    `103 100 40960 /opt/homebrew/bin/node /Users/u/.local/agency/plugins/sessions/agency-plugin-abc.p1/root-4/notes/mcp/web.cjs COPILOT_AGENT_SESSION_ID=${S1}`,
    `104 100 30720 agency mcp search --service-uri https://example.com COPILOT_AGENT_SESSION_ID=${S1}`,
    // Wrapper child under PID 104: must not be double-counted as a second copy of search.
    `105 104 20480 /Users/u/.config/agency/CurrentVersion/agency mcp native search COPILOT_AGENT_SESSION_ID=${S1}`,
    // Shell tool child under runtime: must not be counted as an MCP server.
    `106 100 10240 /bin/bash --norc --noprofile -c ls COPILOT_AGENT_SESSION_ID=${S1}`,
    // Extension hosts carry an undashed COPILOT_AGENT_SESSION_ID and their session in the last SESSION_ID.
    `107 100 61440 /Users/u/Library/Caches/copilot-sdk/cli/1.0/copilot extension_bootstrap.mjs SESSION_ID=${S3} COPILOT_AGENT_SESSION_ID=11111111111111111111111111111111 SESSION_ID=${S1}`,
    `108 100 61440 /Users/u/Library/Caches/copilot-sdk/cli/1.0/copilot extension_bootstrap.mjs COPILOT_AGENT_SESSION_ID=22222222222222222222222222222222 SESSION_ID=${S1}`,
    // Second session hosted on the same shared runtime.
    `109 100 40960 /Applications/GitHub Copilot.app/Contents/Resources/plugins/computer-use/computer-use-mcp COPILOT_AGENT_SESSION_ID=${S2}`,
    `110 100 40960 /opt/homebrew/bin/node /Users/u/.local/agency/plugins/sessions/agency-plugin-abc.p1/root-4/notes/mcp/bootstrap.cjs COPILOT_AGENT_SESSION_ID=${S2}`,
    `111 100 40960 /opt/homebrew/bin/node /Users/u/.local/agency/plugins/sessions/agency-plugin-abc.p1/root-4/notes/mcp/web.cjs COPILOT_AGENT_SESSION_ID=${S2}`,
    `112 100 30720 agency mcp search --service-uri https://example.com COPILOT_AGENT_SESSION_ID=${S2}`,
    `113 100 61440 /Users/u/Library/Caches/copilot-sdk/cli/1.0/copilot extension_bootstrap.mjs COPILOT_AGENT_SESSION_ID=33333333333333333333333333333333 SESSION_ID=${S2}`,
  ].join('\n');

  const ok = summarizeCopilotProcesses(healthyPs);
  assert.equal(ok.processes, 4, '1 copilot-runtime + 3 copilot extension hosts');
  assert.equal(ok.sessions, 2);
  assert.equal(ok.rss_gb, 0.57);
  assert.equal(ok.mb_per_session, 290);
  assert.deepEqual(ok.mcp_by_session, {
    [S1]: { 'computer-use-mcp': 1, 'notes/bootstrap': 1, 'notes/web': 1, search: 1 },
    [S2]: { 'computer-use-mcp': 1, 'notes/bootstrap': 1, 'notes/web': 1, search: 1 },
  });
  assert.deepEqual(problems(rec('mini', '2026-11-14T19:59:00Z', { copilot: ok })), []);

  // Now add a real per-session duplicate leak on S1: extra copies of notes/bootstrap and search.
  const leakyPs = [
    healthyPs,
    `120 100 40960 /opt/homebrew/bin/node /Users/u/.local/agency/plugins/sessions/agency-plugin-xyz.p2/root-4/notes/mcp/bootstrap.cjs COPILOT_AGENT_SESSION_ID=${S1}`,
    `121 100 30720 agency mcp search --service-uri https://example.com COPILOT_AGENT_SESSION_ID=${S1}`,
    `122 100 30720 agency mcp search --service-uri https://example.com COPILOT_AGENT_SESSION_ID=${S1}`,
  ].join('\n');
  const leaky = summarizeCopilotProcesses(leakyPs);
  assert.equal(leaky.mcp_by_session[S1]['notes/bootstrap'], 2);
  assert.equal(leaky.mcp_by_session[S1].search, 3);
  assert.equal(leaky.mcp_by_session[S2].search, 1);
  assert.deepEqual(problems(rec('mini', '2026-11-14T19:59:00Z', { copilot: leaky })), [
    'session aaaaaaaa has duplicate MCP children: notes/bootstrap×2, search×3',
  ]);

  // Empty host and pre-parsed row arrays work cleanly.
  assert.deepEqual(summarizeCopilotProcesses(''), { processes: 0, rss_gb: 0, sessions: 0, mb_per_session: null, mcp_by_session: {} });
  const fromRows = summarizeCopilotProcesses([
    { pid: 10, ppid: 1, rssKb: 262144, command: '/usr/local/bin/copilot-runtime --server' },
    { pid: 11, ppid: 10, rssKb: 10240, command: 'python3 -m calendar_mcp COPILOT_AGENT_SESSION_ID=sess-1' },
  ]);
  assert.deepEqual(fromRows, { processes: 1, rss_gb: 0.25, sessions: 1, mb_per_session: 256, mcp_by_session: { 'sess-1': { calendar_mcp: 1 } } });
});

test('sampleHostHealth produces the exact fleet record fields end to end with housesitter fleet CLI', () => {
  const sample = sampleHostHealth({
    platform: 'darwin',
    exec: (cmd) => {
      if (cmd === '/usr/sbin/sysctl') return 'vm.swapusage: total = 14.30G  used = 13.80G  free = 0.50G';
      if (cmd === '/bin/ps') return [
        '200 1 1048576 /opt/copilot-runtime --server',
        '201 200 20480 /opt/bin/node /opt/plugins/files/mcp/server.js COPILOT_AGENT_SESSION_ID=sess-1',
        '202 200 20480 /opt/bin/node /opt/plugins/files/mcp/server.js COPILOT_AGENT_SESSION_ID=sess-1',
      ].join('\n');
      return null;
    },
  });
  assert.deepEqual(sample.swap, { used_gb: 13.8, total_gb: 14.3, pct: 96.5 });
  assert.equal(sample.copilot.processes, 1);
  assert.equal(sample.copilot.rss_gb, 1);
  assert.equal(sample.copilot.mb_per_session, 1024);
  assert.deepEqual(sample.copilot.mcp_by_session, { 'sess-1': { 'files/server': 2 } });

  const file = path.join(scratch, 'health-gist.json');
  fs.writeFileSync(file, JSON.stringify(gist({ 'mini.json': rec('mini', new Date(Date.now() - 60000).toISOString(), sample) })));
  const res = spawnSync(process.execPath, [BIN, 'fleet', '--from', file, '--json'], { encoding: 'utf8' });
  assert.equal(res.status, 1);
  const row = JSON.parse(res.stdout).rows[0];
  assert.deepEqual(row.swap, { used_gb: 13.8, total_gb: 14.3, pct: 96.5 });
  assert.equal(row.copilot.mb_per_session, 1024);
  assert.deepEqual(row.issues, [
    'swap 13.8/14.3 GB (97%), above 90%',
    'session sess-1 has duplicate MCP children: files/server×2',
  ]);

  const nonDarwin = sampleHostHealth({ platform: 'linux', exec: () => '' });
  assert.equal(nonDarwin.swap, null);
  assert.equal(nonDarwin.copilot.processes, 0);
});
