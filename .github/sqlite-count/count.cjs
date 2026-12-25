const cp = require('node:child_process');
const { syncBuiltinESMExports } = require('node:module');
const path = require('node:path');
const file = path.basename(process.argv[1] || 'parent');
const counts = {}, samples = {};
const limit = Number(process.env.SQLITE_LIMIT || Infinity);
let starts = 0;
function before(cmd, args) {
  if (path.basename(cmd) !== 'sqlite3') return;
  if (starts >= limit) throw Error(`Local observation stopped at ${limit} SQLite starts`);
  const query = args.at(-1);
  const kind = args.includes('-version') ? 'version' :
    !args.includes('-readonly') ? 'seed/write' :
    /AS workspace_id/.test(query) ? 'snapshot' :
    /s\.reasoning_effort/.test(query) ? 'prepareSend' :
    /SELECT COUNT/.test(query) ? 'busyCount' :
    /AS running/.test(query) ? 'sessionProgress' :
    /ItemTable/.test(query) ? 'WebKit' :
    /worktrees wt/.test(query) ? 'restartSnapshot' : 'other';
  if (!process.env.SQLITE_COUNTS_ONLY && !samples[kind]) {
    const length = Error.stackTraceLimit;
    Error.stackTraceLimit = 22;
    samples[kind] = new Error().stack.split('\n').filter(x => x.includes('file:')).map(x => x.replace(/.*\/([^/]+\.mjs:\d+):\d+\)?$/, '$1')).slice(0, 10);
    Error.stackTraceLimit = length;
  }
  return (pid) => {
    if (!pid) throw Error('SQLite spawn did not return a PID');
    starts++;
    counts[kind] = (counts[kind] || 0) + 1;
  };
}
const spawn = cp.ChildProcess.prototype.spawn, sync = cp.spawnSync;
cp.ChildProcess.prototype.spawn = function(opts) {
  const record = before(opts.file, opts.args);
  const result = spawn.call(this, opts);
  if (record && !result) record(this.pid);
  return result;
};
cp.spawnSync = function(cmd, args, ...rest) {
  const record = before(cmd, args);
  const result = sync.call(this, cmd, args, ...rest);
  if (record && result.pid > 0) record(result.pid);
  return result;
};
syncBuiltinESMExports();
process.on('exit', () => {
  if (starts || file.endsWith('.test.mjs')) console.error('SQLITE_TRACE ' + JSON.stringify({file, starts, counts, samples}));
});
