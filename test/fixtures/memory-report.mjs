import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { lookAtTable, memoryProblems, memoryUsers, tellAgent } from '../../src/memory.mjs';
import { record } from '../../src/check-in.mjs';

export const TOP = 'PID MEM COMMAND\n11 16384M copilot\n12 8192M+ copilot\n13 6144M claude\n14 20M Playwright\n15 80M Chrome for Testing';
export const DIALOG = [{ name: 'Playwright', gb: 44.4 }, { name: 'Chrome for Testing', gb: 44.4 }];

export async function memoryReport(state, mode = 'open', now = Date.now()) {
  fs.mkdirSync(state, { recursive: true });
  const at = new Date(now).toISOString(), closed = mode === 'closed';
  fs.writeFileSync(path.join(state, 'memory-told.json'), '{}');
  fs.writeFileSync(path.join(state, 'memory.json'), JSON.stringify({
    at, boxes: closed ? [] : [{ id: 7, since: at, memory: true, figures: DIALOG }],
    ...(closed ? { closed: at } : {}),
    events: [{ key: closed ? 'closed' : 'box 7', at, times: 1, line: closed ? 'The memory box is no longer on the screen.' : "macOS's memory box is open." }],
  }));
  if (mode === 'table') {
    fs.rmSync(path.join(state, 'memory.json'));
    await lookAtTable({ state, now, deps: { table: async () => ({ used: 820, limit: 1000 }), clock: () => now }, st: { at, boxes: [], events: [], paused: {}, marked: {} } });
  }
  const users = async () => {
    if (mode === 'unavailable') throw new Error('fictional top timed out');
    return memoryUsers(TOP);
  };
  let notice;
  await tellAgent({ state, name: 'Studio', now, users, tell: async (text) => { notice = text; return { ok: true }; } });
  const problems = await memoryProblems(state, now, users);
  return { record: record({ fleet: { name: 'Studio', kind: 'work', agent: 'Build agent' }, prompts: problems, freeGb: 200 }), notice, dialog: DIALOG };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  console.log(JSON.stringify(await memoryReport(process.argv[2], process.argv[3])));
}
