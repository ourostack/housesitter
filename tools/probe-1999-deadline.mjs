import fs from 'node:fs';
import { spawn } from 'node:child_process';

const [seconds, log, command, ...args] = process.argv.slice(2);
if (!Number.isFinite(Number(seconds)) || Number(seconds) <= 0 || !command) throw new Error('Give a positive deadline, log and command');
const output = fs.openSync(log, 'w');
const child = spawn(command, args, { stdio: ['ignore', output, output] });
let expired = false;
let kill;
console.log(`STARTED ${child.pid} ${command}; deadline ${seconds} seconds`);
const timer = setTimeout(() => {
  expired = true;
  child.kill('SIGTERM');
  kill = setTimeout(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); }, 10000);
}, Number(seconds) * 1000);
child.once('error', (error) => { clearTimeout(timer); fs.closeSync(output); console.error(error); process.exitCode = 1; });
child.once('exit', (code, signal) => {
  clearTimeout(timer);
  clearTimeout(kill);
  fs.closeSync(output);
  console.log(`ENDED ${child.pid}: exit=${code}, signal=${signal}, timeout=${expired}`);
  process.exitCode = expired ? 124 : code ?? 1;
});
