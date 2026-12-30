// The real local Doctor, with every host operation replaced by non-secret metadata.
import child from 'node:child_process';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import { PassThrough } from 'node:stream';

os.homedir = () => process.env.FIXTURE_HOME;
Object.defineProperty(process, 'platform', { value: 'darwin' });
process.getuid = () => 501;
const deny = () => { throw new Error('Unexpected host operation in keychain doctor fixture'); };
globalThis.fetch = deny;
child.spawnSync = (file, args) => (file === '/bin/ps' && args[0] === '-p' ? { status: 0, stdout: 'Mon Jan 20 09:00:00 2020\n' } : deny());
child.execFile = (file, args, options, done) => {
  if (file !== '/bin/launchctl' || args[0] !== 'print-disabled') return deny();
  done(null, '', '');
  return {};
};
child.spawn = (file, args, options) => {
  if (!['/bin/ps', '/usr/bin/osascript'].includes(file) || options.stdio[0] !== 'ignore') return deny();
  const proc = new EventEmitter();
  proc.stdout = new PassThrough();
  proc.kill = deny;
  process.nextTick(() => {
    proc.stdout.end(file === '/bin/ps' ? '42 Mon Dec 28 22:40:00 2026 /usr/sbin/securityd\n' : process.env.FIXTURE_STATUS);
    proc.emit('close', 0);
  });
  return proc;
};
syncBuiltinESMExports();
