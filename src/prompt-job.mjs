import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as Prompts from './prompts.mjs';
import { promptJob } from './prompt-delivery.mjs';
import { realTell } from './recovery.mjs';

const PROGRAM = fileURLToPath(import.meta.url);

export function startPromptJob(state, options, start = spawn) {
  fs.mkdirSync(state, { recursive: true, mode: 0o700 });
  const fd = fs.openSync(path.join(state, 'prompt-job.log'), 'a', 0o600);
  try {
    start(process.execPath, [PROGRAM, state, JSON.stringify(options)], { detached: true, stdio: ['ignore', fd, fd] })
      .on('error', (e) => console.error(`Could not start prompt observation: ${e.message}; the next check will try again`)).unref();
  } finally { fs.closeSync(fd); }
}

export async function runPromptJob(state, options, { deps = Prompts.realDeps({ state }), tell = realTell({ state, agent: options.agent, notice: null }), log = console.log } = {}) {
  return promptJob(state, options.kind, async () => {
    if (options.kind === 'heartbeat') {
      const result = await Prompts.pass({ state, hold: options.hold, kvm: options.kvm, deps, tell, log });
      for (const why of result.problems) console.error(`Could not observe prompts: ${why}; the next check will try again`);
      return;
    }
    const { file, name, kvm, close } = options, before = Prompts.savedPrompts(file);
    const keep = (up, was) => { if (JSON.stringify(up) !== JSON.stringify(was)) fs.writeFileSync(file, JSON.stringify(up)); };
    let current = await Prompts.openPrompts(before, { ...deps, looked: Prompts.lookedAt(state), observeReports: true });
    keep(current.up, before);
    if (close) {
      let after;
      const open = await Prompts.closeAbandoned(current.up, { deps: { ...deps, windows: async () => {
        const at = Date.now(), observedLogin = deps.loginSession(), windows = await deps.windows();
        if (deps.loginSession() !== observedLogin) throw new Error('Prompt observation is held: the console login changed during its read; retry with a fresh window list');
        after = { windows, at, observedLogin };
        return windows;
      } }, log });
      const next = after ? await Prompts.openPrompts(open, { ...deps, loginSession: () => after.observedLogin, windows: async () => after.windows, looked: Prompts.lookedAt(state), observeReports: true }, after.at)
        : { ...current, up: open };
      keep(next.up, current.up);
      current = next;
    }
    if (options.agent) keep(await Prompts.tellOfPrompts(current.up, tell, {
      state, name, kvm, deps, observedAt: current.observedAt, observedLogin: current.observedLogin,
    }), current.up);
  });
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(PROGRAM)) {
  try { await runPromptJob(process.argv[2], JSON.parse(process.argv[3])); }
  catch (e) { console.error(`Could not observe prompts: ${e.message}; the next check will try again`); process.exitCode = 1; }
}
