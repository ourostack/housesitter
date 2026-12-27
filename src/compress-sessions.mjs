// Has compress_sessions.py compress the event logs of idle Copilot sessions in place (#1537). Off unless
// `disk_prune.compress_idle_sessions` is true. log_swap.py explains why no line can be lost or refused.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { helper } from './share-files.mjs';

export const COMPRESS = {
  quiet: 5 * 86400000, // a session is idle once nothing in its folder changed for this long
  min: 65536, // smaller logs aren't worth the work
  budget: 5 * 60000,
};
const HELPER = fileURLToPath(new URL('./compress_sessions.py', import.meta.url));
const gib = (b) => `${(b / 2 ** 30).toFixed(1)} GiB`;

// Null when it's off and has nothing to finish.
export async function compressIdleSessions({ on, dry, state, root, until, clock = Date.now, t = COMPRESS, platform = process.platform, run = (job, ms) => helper(job, ms, HELPER) }) {
  if (platform !== 'darwin') return null;
  const stage = path.join(state, 'compress-sessions'), end = Math.min(until, clock() + t.budget);
  const active = on && fs.existsSync(root);
  // A run that was cut short is finished even when this has been turned off since.
  if (!active && (dry || !fs.existsSync(path.join(stage, 'journal.json')))) return null;
  const r = await run({ stage, dry, until: end / 1000, quiet: t.quiet / 1000, min: t.min, ...(active ? { root } : {}) }, Math.max(1000, end - clock() + 120000));
  const res = { compressed: r.compressed || 0, bytes: r.bytes || 0, left: r.left || {}, kept: r.kept || [], recovered: r.recovered || 0, done: Boolean(r.done), ...(r.waits ? { waits: r.waits } : {}), ...(r.busy ? { busy: r.busy } : {}), ...(r.error ? { error: r.error } : {}) };
  res.message = [
    dry ? `would compress the logs of ${res.compressed} idle sessions (they use ${gib(res.bytes)} now)` : `compressed the logs of ${res.compressed} idle sessions (${gib(res.bytes)} smaller)`,
    active && !res.done && !res.busy && !res.error && 'the rest wait for a later pass',
    res.waits && `${res.waits} not finished yet, such as one still open in another program: a later pass looks again`,
    res.recovered && `finished ${res.recovered} files an interrupted run left`,
    res.kept.length && `kept ${res.kept.length} files another program had rewritten, replaced or deleted: ${res.kept.join(', ')}`,
    res.busy, res.error && `stopped: ${res.error}`,
  ].filter(Boolean).join('; ');
  return res;
}
