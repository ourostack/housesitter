import fs from 'node:fs';

export function commandBarrier() {
  const ready = process.env.PROBE_COMMAND_READY, gate = process.env.PROBE_COMMAND_GATE;
  if (!ready && !gate) return 0;
  if (!ready || !gate) throw new Error('The command barrier needs both owned file paths');
  const start = Number(process.hrtime.bigint()) / 1e9;
  console.log('PROBE_COMMAND_READY');
  const wait = new Int32Array(new SharedArrayBuffer(4));
  while (!fs.existsSync(gate)) {
    if (Number(process.hrtime.bigint()) / 1e9 - start >= 20) throw new Error('The command barrier exceeded its 20-second deadline');
    Atomics.wait(wait, 0, 0, 1);
  }
  return Number(process.hrtime.bigint()) / 1e9 - start;
}
