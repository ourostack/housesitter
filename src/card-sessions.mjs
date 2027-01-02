// Which cards of a desk, and which issues, an agent's session is working on, on any Mac. Desk keeps one ref per session in the desk's own
// repository, `refs/seats/<hash>`: its commit's subject says the card and when the session last showed itself. Desk sends a new
// one every three minutes and takes the ref away when the session ends.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { readJson } from './recovery.mjs';

const SILENT_MS = 10 * 60000; // Desk's own limit: after this another Mac may take the card, so its session counts as gone
const TRY_MS = 25000; // an overloaded Mac can need this long for one step, and after ten minutes without an answer every session would count as gone
const run = promisify(execFile);

// Not a look at the clone's own refs: those are only as new as its last fetch, and a seat is never among them.
async function seatsOf(desk, known) {
  const git = async (...args) => (await run('git', ['-C', desk, ...args], {
    encoding: 'utf8', timeout: TRY_MS, killSignal: 'SIGKILL', maxBuffer: 1 << 24, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  })).stdout;
  const shown = (await git('ls-remote', 'origin', 'refs/seats/*')).split('\n').map((l) => l.split('\t')[0]).filter((sha) => /^[0-9a-f]{40,64}$/.test(sha));
  const fresh = [...new Set(shown.filter((sha) => !known[sha]))];
  if (fresh.length) {
    // A record has no history and no files, so Git needn't work out which of the desk's it shares, nor look for submodules.
    await git('-c', 'fetch.negotiationAlgorithm=noop', 'fetch', '-q', '--no-tags', '--no-write-fetch-head', '--no-auto-maintenance', '--no-recurse-submodules', 'origin', ...fresh);
    for (const line of (await git('log', '--no-walk', '--format=%H %s', ...fresh)).split('\n').filter(Boolean)) {
      let said = null;
      try { said = JSON.parse(line.slice(line.indexOf(' ') + 1)); } catch { /* not a session's record */ }
      const [, card = /^[\w.-]+\/[\w.-]+#\d+$/.exec(said?.seat ?? '')?.[0]] = /^[^/#]+\/([^/#]+\/[^/#]+)$/.exec(said?.seat ?? '') ?? []; // `<desk>/<track>/<card>`, or an issue as `<owner>/<repository>#<number>`
      known[line.split(' ')[0]] = { card: said?.unfinished ? null : card ?? null, at: Date.parse(said?.lastActivityAt) || 0, host: typeof said?.host === 'string' ? said.host : null };
    }
  }
  return Object.fromEntries(shown.filter((sha) => known[sha]).map((sha) => [sha, known[sha]]));
}

/** The cards, as `<track>/<card>`, and the issues that a session has now, each with the machine of every such session and when it last showed itself. A desk that can't be asked keeps its last answer, which runs out by itself. */
export async function cardSessions(desks, file, { now = Date.now() } = {}) {
  const before = readJson(file) ?? {}, seats = {};
  await Promise.all([...new Set(desks)].filter((desk) => fs.existsSync(path.join(desk, '.git'))).map(async (desk) => {
    try { seats[desk] = await seatsOf(desk, { ...before[desk] }); }
    catch (e) {
      seats[desk] = before[desk] ?? {};
      console.error(`Could not ask ${desk} which cards have a session: ${String(e.stderr || e.message).trim().split('\n')[0]}`);
    }
  }));
  try { fs.writeFileSync(file, JSON.stringify(seats), { mode: 0o600 }); } catch (e) { console.error(`Could not remember which cards have a session: ${e.message}`); }
  const working = new Map();
  for (const { card, at, host } of Object.values(seats).flatMap((s) => Object.values(s)).filter((s) => s.card && now - s.at < SILENT_MS)) {
    working.set(card, [...working.get(card) ?? [], { host: host ?? null, at }]);
  }
  return working;
}
