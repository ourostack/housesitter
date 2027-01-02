import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';

const [source, evidence] = process.argv.slice(2);
const children = [];
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const homes = ['Studio', 'Garage'].map((name) => ({ name, home: path.join(process.env.HOME, `native-${name}`) }));
const stop = async (child) => {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill('SIGTERM');
  for (let i = 0; i < 50 && child.exitCode === null && child.signalCode === null; i++) await pause(100);
  if (child.exitCode === null && child.signalCode === null) {
    child.kill('SIGKILL');
    for (let i = 0; i < 50 && child.exitCode === null && child.signalCode === null; i++) await pause(100);
    if (child.exitCode === null && child.signalCode === null) throw new Error(`cleanup_pending: owned fictional process ${child.pid}`);
  }
};
const finish = async () => {
  for (const child of children) await stop(child);
  fs.writeFileSync(path.join(evidence, 'native-processes-ended.json'), JSON.stringify(children.map((child) => ({
    pid: child.pid, exit: child.exitCode, signal: child.signalCode,
  })), null, 2));
  process.exit(0);
};
process.on('SIGTERM', finish);
setTimeout(finish, 20 * 60000);
const start = async ({ home, name }) => {
  fs.mkdirSync(home, { recursive: true });
  const child = spawn('python3', [path.join(source, 'test', 'fixtures', 'strand.py'), home, name], { stdio: ['ignore', 'pipe', 'inherit'] });
  children.push(child);
  console.log(`STARTED ${child.pid} fictional ${name}; deadline 20 minutes; CREATED ${home}`);
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  for (let i = 0; i < 300; i++) {
    if (/http:\/\/127\.0\.0\.1:\d+/.test(output)) return output.trim().split('\n')[0];
    if (child.exitCode !== null) throw new Error(`Fictional ${name} exited before readiness: ${child.exitCode}`);
    await pause(100);
  }
  throw new Error(`Fictional ${name} did not become ready`);
};
try {
  const urls = [];
  const id = randomUUID();
  for (const item of homes) {
    const url = await start(item);
    for (const text of ['slowly count the Macs', 'on both']) {
      const response = await fetch(`${url}/api/talk`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'http://127.0.0.1:4173' },
        body: JSON.stringify({ text, id: text === 'on both' ? id : randomUUID(), moves: true }),
        signal: AbortSignal.timeout(15000),
      });
      if (!response.ok) throw new Error(`Fictional message setup returned ${response.status}`);
    }
    await stop(children.at(-1));
  }
  await pause(12000);
  fs.writeFileSync(path.join(homes[1].home, 'slow'), '1');
  for (const item of homes) urls.push(await start(item));
  const ready = { id, homes, urls, launch: `(${urls.map((url) => `"${url}"`).join(',')})` };
  fs.writeFileSync(path.join(evidence, 'native-fixture.json'), JSON.stringify(ready, null, 2));
  console.log('READY fictional held message on both KVMs');
} catch (error) {
  fs.writeFileSync(path.join(evidence, 'native-fixture-error.txt'), error.stack);
  for (const child of children) await stop(child);
  process.exit(1);
}
