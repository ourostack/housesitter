import './setup.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  OR,
  isPlaywrightBrowserCommand,
  parseEtime,
  parsePsTable,
  pass,
  pickOrphans,
  reapOrphanBrowsers,
  selectOrphanBrowsers,
  settings,
} from '../src/orphan-reap.mjs';

const H = 3_600_000;
const M = 60_000;
const P = (pid, ppid, command, ageH = 5, rssKb = 100000) => ({ pid, ppid, ageMs: ageH * H, ageSec: Math.round(ageH * 3600), rssKb, command });
const s = settings({});
const scratch = () => '/Users/a/code/x-worktrees/lane1';

test('parseEtime reads ps elapsed time', () => {
  assert.equal(parseEtime('05:10'), 310000);
  assert.equal(parseEtime('15:00'), 900000);
  assert.equal(parseEtime('2:03:04'), 7384000);
  assert.equal(parseEtime('1-00:00:01'), 86401000);
  assert.equal(parseEtime('junk'), null);
});

test('parsePsTable parses ps stdout including headers, blank lines, and paths with spaces', () => {
  const sample = [
    '  PID  PPID     ELAPSED    RSS COMMAND',
    '',
    '29969     1 01-21:24:47 175424 /Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge --no-startup-window',
    '42100     1       15:00 512000 /Users/a/.pw-polish-browsers/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing --headless',
    '42101 42100       14:59 128000 /Users/a/.pw-polish-browsers/Google Chrome for Testing.app/Contents/Frameworks/Google Chrome for Testing Framework.framework/Helpers/Google Chrome for Testing Helper (Renderer) --type=renderer',
    'not a valid ps row',
  ].join('\n');
  const rows = parsePsTable(sample);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows[0], {
    pid: 29969,
    ppid: 1,
    etime: '01-21:24:47',
    ageMs: (((1 * 24 + 21) * 60 + 24) * 60 + 47) * 1000,
    ageSec: ((1 * 24 + 21) * 60 + 24) * 60 + 47,
    rssKb: 175424,
    command: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge --no-startup-window',
  });
  assert.equal(rows[1].pid, 42100);
  assert.equal(rows[1].ageSec, 900);
  assert.match(rows[1].command, /Google Chrome for Testing --headless$/);
  assert.equal(rows[2].ppid, 42100);
  assert.equal(rows[2].ageSec, 899);
});

test('an orphaned lane browser and its children are picked', () => {
  const procs = [
    P(10, 1, '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge --user-data-dir=/tmp/github-browser-abc'),
    P(11, 10, 'Edge Helper (GPU)'),
  ];
  const [r] = pickOrphans(procs, s);
  assert.deepEqual(r.pids, [10, 11]);
  assert.equal(r.kind, 'browser');
});

test('a young browser (<15m), a parented browser and Ari\'s own Edge/Chrome/Safari are left alone', () => {
  assert.equal(pickOrphans([P(10, 1, 'chrome-headless-shell --x', 0.1)], s).length, 0);
  assert.equal(pickOrphans([P(10, 99, 'chrome-headless-shell --x')], s).length, 0);
  assert.equal(pickOrphans([P(10, 1, '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge')], s).length, 0);
  assert.equal(pickOrphans([P(10, 1, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')], s).length, 0);
  assert.equal(pickOrphans([P(10, 1, '/Applications/Safari.app/Contents/MacOS/Safari')], s).length, 0);
});

test('isPlaywrightBrowserCommand strictly matches Playwright/automation headless browsers and rejects user/app browsers', () => {
  const shouldMatch = [
    '/Users/a/Library/Caches/ms-playwright/chromium-1148/chrome-mac/Chromium.app/Contents/MacOS/Chromium --headless',
    '/Users/a/Library/Caches/ms-playwright/chromium_headless_shell-1148/chrome-mac/headless_shell --no-sandbox',
    'chrome-headless-shell --disable-gpu',
    '/opt/browsers/chrome-headless-shell --headless',
    '/Users/a/code/.pw-polish-browsers/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing --headless',
    '/Users/a/Library/Caches/ms-playwright/webkit-2158/pw_run.sh --inspector-pipe',
    '/custom/browsers/webkit-2158/Playwright.app/Contents/MacOS/Playwright --headless',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --test-type=webdriver --user-data-dir=/var/folders/ab/cd/T/playwright_chromiumdev_profile-xyz',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge --remote-debugging-pipe --user-data-dir="/Users/a/My Dir/playwright-profile-1"',
  ];
  for (const cmd of shouldMatch) {
    assert.equal(isPlaywrightBrowserCommand(cmd), true, `expected match: ${cmd}`);
  }

  const mustNotMatch = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=/Users/a/Library/Application Support/Google/Chrome',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --remote-debugging-pipe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --test-type=webdriver --user-data-dir=/Users/a/personal-profile',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge --no-startup-window',
    '/Applications/Microsoft Edge.app/Contents/Frameworks/Microsoft Edge Framework.framework/Versions/159.0/Helpers/msedge_crashpad_handler --database=/Users/a/Library/Application Support/Microsoft Edge/Crashpad',
    '/Applications/Safari.app/Contents/MacOS/Safari',
    '/Applications/Safari.app/Contents/MacOS/Safari --test-type=webdriver --user-data-dir=/tmp/playwright-1',
    '/System/Library/Frameworks/WebKit.framework/Versions/A/XPCServices/com.apple.WebKit.WebContent.xpc/Contents/MacOS/com.apple.WebKit.WebContent',
    '/Applications/Microsoft Teams.app/Contents/Helpers/Microsoft Teams WebView.app/Contents/MacOS/Microsoft Teams WebView --user-data-dir=/Users/a/Library/Containers/com.microsoft.teams2/EBWebView',
    '/Applications/Copilot.app/Contents/Frameworks/Microsoft Edge Framework.framework/Helpers/msedge_crashpad_handler',
    'node scripts/inspect.mjs --browser /Users/a/Library/Caches/ms-playwright/chromium/chrome',
    'grep -i ms-playwright/ /var/log/system.log',
  ];
  for (const cmd of mustNotMatch) {
    assert.equal(isPlaywrightBrowserCommand(cmd), false, `must NEVER match: ${cmd}`);
  }
});

test('selectOrphanBrowsers enforces ppid===1, Playwright binary match, and >= 900s (15m) age', () => {
  assert.equal(OR.playwrightMinSec, 900);
  const ps = parsePsTable([
    // NEVER touch: normal Chrome, normal Edge, Safari, Teams WebView, Copilot, system WebKit (all ppid=1, old)
    '1001 1 02-00:00:00 400000 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --no-first-run',
    '1002 1 02-00:00:00 300000 /Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge --no-startup-window',
    '1003 1 02-00:00:00 200000 /Applications/Safari.app/Contents/MacOS/Safari',
    '1004 1 02-00:00:00 900000 /System/Library/Frameworks/WebKit.framework/Versions/A/XPCServices/com.apple.WebKit.WebContent.xpc/Contents/MacOS/com.apple.WebKit.WebContent',
    '1005 1 02-00:00:00 100000 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --remote-debugging-pipe',
    // NEVER touch: live parented Playwright browser (ppid !== 1, old)
    '2001 999 03:00:00 500000 /Users/a/Library/Caches/ms-playwright/chromium-1148/chrome-mac/Chromium.app/Contents/MacOS/Chromium --headless',
    '2002 2001 03:00:00 250000 /Users/a/Library/Caches/ms-playwright/chromium-1148/chrome-mac/Chromium.app/Contents/Frameworks/Chromium Framework.framework/Helpers/Chromium Helper (Renderer)',
    // NEVER touch: young orphaned Playwright browser (< 15 min: 14:59 = 899 s)
    '3001 1 14:59 450000 /Users/a/Library/Caches/ms-playwright/chromium-1148/chrome-mac/Chromium.app/Contents/MacOS/Chromium --headless',
    // MUST select: orphaned PPID=1 ms-playwright browser at exact 15:00 boundary + its child helper
    '4001 1 15:00 300000 /Users/a/Library/Caches/ms-playwright/chromium-1148/chrome-mac/Chromium.app/Contents/MacOS/Chromium --headless',
    '4002 4001 15:00 212000 /Users/a/Library/Caches/ms-playwright/chromium-1148/chrome-mac/Chromium.app/Contents/Frameworks/Chromium Helper (GPU)',
    // MUST select: orphaned PPID=1 Google Chrome for Testing (20 min)
    '4010 1 20:00 409600 /Users/a/code/.pw-polish-browsers/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing --headless',
    // MUST select: orphaned PPID=1 chrome-headless-shell (45 min)
    '4020 1 45:00 204800 /opt/pw/chrome-headless-shell --no-sandbox',
    // MUST select: orphaned PPID=1 Chrome with --test-type=webdriver AND Playwright user-data-dir (30 min)
    '4030 1 30:00 102400 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --test-type=webdriver --user-data-dir=/var/folders/x/playwright_chromiumdev_profile-abc',
  ].join('\n'));

  const picked = selectOrphanBrowsers(ps);
  assert.deepEqual(picked.map((t) => t.pid), [4020, 4030, 4010, 4001]);
  const msPw = picked.find((t) => t.pid === 4001);
  assert.deepEqual(msPw.pids, [4001, 4002]);
  assert.equal(msPw.rssKb, 512000);
  assert.equal(msPw.rssMb, 500);
  assert.equal(msPw.ageSec, 900);

  // Configurable minAgeSec: raising to 1800s skips 15m and 20m orphans, keeping 30m and 45m.
  const olderOnly = selectOrphanBrowsers(ps, { minAgeSec: 1800 });
  assert.deepEqual(olderOnly.map((t) => t.pid), [4020, 4030]);
});

test('reapOrphanBrowsers supports --dry-run without killing or sleeping, and escalates SIGTERM -> SIGKILL only for survivors', async () => {
  const targets = [
    { pid: 4001, pids: [4001, 4002], kind: 'browser', ageMs: 20 * M, rssKb: 512000, command: '/Users/a/Library/Caches/ms-playwright/chromium/Chromium --headless' },
    { pid: 4010, pids: [4010], kind: 'browser', ageMs: 45 * M, rssKb: 204800, command: 'chrome-headless-shell --headless' },
  ];

  // 1. Dry-run touches nothing
  const dryCalls = [];
  const dryLogs = [];
  const dry = await reapOrphanBrowsers(targets, {
    dryRun: true,
    graceMs: 2500,
    kill: (pid, sig) => { dryCalls.push([pid, sig]); return true; },
    sleep: async (ms) => { dryCalls.push(['sleep', ms]); },
    say: (l) => dryLogs.push(l),
    now: () => 0,
  });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.action, 'would_reap');
  assert.equal(dry.reaped.length, 2);
  assert.equal(dry.totalRssMb, 700);
  assert.deepEqual(dryCalls, []);
  assert.ok(dryLogs.some((l) => /\[dry-run\].*pid 4001.*500 MB.*age 20m00s/.test(l)));

  // 2. Live run: pid 4001 ignores SIGTERM (must get SIGKILL), pids 4002 & 4010 exit cleanly on SIGTERM (no SIGKILL)
  const calls = [];
  const alive = new Set([4001, 4002, 4010]);
  const logs = [];
  const live = await reapOrphanBrowsers(targets, {
    dryRun: false,
    graceMs: 1500,
    kill: (pid, sig) => {
      calls.push([pid, sig]);
      if (sig === 0) return alive.has(pid);
      if (!alive.has(pid)) return false;
      if (sig === 'SIGTERM' && pid !== 4001) alive.delete(pid);
      if (sig === 'SIGKILL') alive.delete(pid);
      return true;
    },
    sleep: async (ms) => { calls.push(['sleep', ms]); },
    say: (l) => logs.push(l),
    now: () => 0,
  });

  assert.equal(live.action, 'reaped');
  assert.equal(live.reaped.length, 2);
  assert.equal(alive.size, 0);
  // Batched single sleep between SIGTERM wave and liveness probe + SIGKILL fallback
  assert.deepEqual(calls, [
    [4001, 'SIGTERM'],
    [4002, 'SIGTERM'],
    [4010, 'SIGTERM'],
    ['sleep', 1500],
    [4001, 0],
    [4001, 'SIGKILL'],
    [4002, 0],
    [4010, 0],
  ]);
  const stuck = live.reaped.find((r) => r.pid === 4001);
  const clean = live.reaped.find((r) => r.pid === 4010);
  assert.equal(stuck.sigkillFallback, true);
  assert.deepEqual(stuck.killPids, [4001]);
  assert.equal(clean.sigkillFallback, false);
  assert.deepEqual(clean.killPids, []);
  assert.ok(logs.some((l) => /SIGTERM->SIGKILL\(4001\)/.test(l)));
  assert.ok(logs.some((l) => /pid 4010.*via SIGTERM /.test(l)));
});

test('a dev server is reaped only from a scratch folder', () => {
  const procs = [P(20, 1, '/usr/bin/python3 -m http.server 8788')];
  assert.equal(pickOrphans(procs, s, scratch).length, 1);
  assert.equal(pickOrphans(procs, s, () => '/Users/a/code/shepherd').length, 0);
  assert.equal(pickOrphans(procs, s, () => null).length, 0);
});

test('copilot runtimes and protected pids are never picked', () => {
  const procs = [P(30, 1, 'node vite preview --copilot-runtime'), P(31, 1, 'python -m http.server 1')];
  assert.deepEqual(pickOrphans(procs, s, scratch, new Set([31])), []);
});

test('pass kills each tree once, escalates SIGKILL when isAlive reports survivor, and a dry run kills nothing', async () => {
  const killed = [];
  const deps = () => ({
    now: () => 0, cfg: () => ({}), self: () => 999,
    procs: () => [P(999, 5, 'node housesitter'), P(10, 1, 'chrome-headless-shell', 0.5), P(11, 10, 'helper', 0.5)],
    cwd: () => null, kill: (p) => { killed.push(p); return true; },
    readState: () => null, writeState: () => {},
  });
  const dry = await pass({ dry_run: true }, deps(), () => {});
  assert.equal(killed.length, 0);
  assert.equal(dry.reaped.length, 1);
  const r = await pass({}, deps(), () => {});
  assert.deepEqual(killed, [10, 11]);
  assert.equal(r.action, 'reaped');

  // With isAlive + sleep injected (as in realReapDeps), stuck Chromium gets SIGKILL after graceMs.
  const signals = [];
  const alive = new Set([10, 11]);
  const res = await pass({}, {
    now: () => 0,
    cfg: () => ({ orphan_reap: { kill_grace_ms: 500 } }),
    self: () => 999,
    procs: () => [P(999, 5, 'node housesitter'), P(10, 1, '/Users/a/ms-playwright/chromium/Chromium --headless', 0.3), P(11, 10, 'Chromium Helper', 0.3)],
    cwd: () => null,
    kill: (pid, sig) => {
      signals.push([pid, sig]);
      if (sig === 'SIGTERM' && pid === 11) alive.delete(pid);
      if (sig === 'SIGKILL') alive.delete(pid);
      return true;
    },
    isAlive: (pid) => alive.has(pid),
    sleep: async (ms) => { signals.push(['sleep', ms]); },
    readState: () => null,
    writeState: () => {},
  }, () => {});
  assert.deepEqual(signals, [[10, 'SIGTERM'], [11, 'SIGTERM'], ['sleep', 500], [10, 'SIGKILL']]);
  assert.equal(res.reaped[0].sigkillFallback, true);
  assert.deepEqual(res.reaped[0].killPids, [10]);
});

test('orphan_reap.enabled false turns it off', async () => {
  const r = await pass({}, { now: () => 0, cfg: () => ({ orphan_reap: { enabled: false } }) }, () => {});
  assert.equal(r.action, 'disabled');
});

test('an orphaned Playwright WebKit and its helpers are picked, but the system WebKit services of an app never are', () => {
  const pw = '/Users/a/Library/Caches/ms-playwright/webkit-2158/';
  const procs = [
    P(40, 1, `${pw}pw_run.sh --inspector-pipe`),
    P(41, 1, `${pw}Playwright.app/Contents/Frameworks/WebKit.framework/Versions/A/XPCServices/com.apple.WebKit.WebContent.xpc/Contents/MacOS/com.apple.WebKit.WebContent`),
    P(42, 1, '/custom/browsers/webkit-2158/Playwright.app/Contents/MacOS/Playwright --headless'),
    P(50, 1, '/System/Library/Frameworks/WebKit.framework/Versions/A/XPCServices/com.apple.WebKit.WebContent.xpc/Contents/MacOS/com.apple.WebKit.WebContent', 24, 9_000_000),
    P(51, 1, '/System/Library/Frameworks/WebKit.framework/Versions/A/XPCServices/com.apple.WebKit.Networking.xpc/Contents/MacOS/com.apple.WebKit.Networking'),
  ];
  const picked = pickOrphans(procs, s);
  assert.deepEqual(picked.map((r) => r.root.pid).sort(), [40, 41, 42]);
  assert.ok(picked.every((r) => r.kind === 'browser'));
});
