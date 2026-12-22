import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appLiveness, DEFAULT_APP } from '../src/copilot-app.mjs';

test('the app is up only when its own process holds memory: a watcher that names it, or a job\'s file, is no proof', async () => {
  const dir = '/Applications/GitHub Copilot.app', exe = `${dir}/Contents/MacOS/github`;
  const deps = (procs, mb) => ({ appDir: () => dir, ps: async () => procs, startedAt: async () => 1000, footprintMb: async () => mb });
  const watcher = { pid: 5, ppid: 1, command: `bash -c while pgrep -f ${exe}; do sleep 5; done` };
  assert.deepEqual(await appLiveness(deps([watcher], 900)), { app: DEFAULT_APP, alive: false, pid: null, footprint_mb: null });
  const up = await appLiveness(deps([watcher, { pid: 9, ppid: 1, command: exe }], 900));
  assert.equal(up.alive, true); assert.equal(up.pid, 9); assert.equal(up.footprint_mb, 900);
  assert.equal((await appLiveness(deps([{ pid: 9, ppid: 1, command: exe }], null))).alive, null);
});
