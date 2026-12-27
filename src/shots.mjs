// Pictures of a Mac's screen, saved for whoever asked. They can show its owner's mail, so none is kept: each is deleted
// KEEP_MS after it was taken, by the next one saved or by the calendar-jobs job, whichever comes first.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { actorOf } from './screen-clear.mjs';

export const KEEP_MS = 10 * 60_000;
export const shotsDir = (home = process.env.HOME || os.homedir()) => path.join(home, 'Library', 'Caches', 'housesitter');

export function sweepShots({ dir = shotsDir(), now = Date.now() } = {}) {
  let names;
  try { names = fs.readdirSync(dir).filter((f) => /-\d{4}-\d\d-\d\dT[\d-]+Z\.jpg$/.test(f)); } catch { return; }
  for (const f of names) {
    const file = path.join(dir, f);
    try { if (now - fs.statSync(file).mtimeMs > KEEP_MS) fs.rmSync(file, { force: true }); } catch { /* gone, or the next sweep's */ }
  }
}

export function saveShot(name, buf, { dir = shotsDir(), now = Date.now() } = {}) {
  sweepShots({ dir, now });
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `${name}-${new Date(now).toISOString().replace(/[:.]/g, '-')}.jpg`);
  fs.writeFileSync(file, buf, { mode: 0o600 });
  return file;
}

// The size of the last screenshot this session took of a Mac, never the picture itself. Each command is its own process, so
// without this a click couldn't know which picture its point was read in (#1747). Kept per session: another session's
// screenshot of the same Mac must not change what this one's coordinates mean.
const LAST_KEEP_MS = 7 * 86400_000;
export function lastPicture(mac, { dir = path.join(shotsDir(), 'last-picture'), actor = actorOf(), now = Date.now } = {}) {
  const file = path.join(dir, `${createHash('sha256').update(JSON.stringify([mac, actor])).digest('hex').slice(0, 32)}.json`);
  const size = (s) => s && [s.width, s.height].every((n) => Number.isInteger(n) && n > 0);
  return {
    read() {
      try { const p = JSON.parse(fs.readFileSync(file, 'utf8')); return size(p) && size(p.real) ? p : null; } catch { return null; }
    },
    write({ width, height, real }) {
      fs.rmSync(file, { force: true }); // first, and allowed to throw: an older size left behind would send the next click astray
      try {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        for (const f of fs.readdirSync(dir)) try { if (now() - fs.statSync(path.join(dir, f)).mtimeMs > LAST_KEEP_MS) fs.rmSync(path.join(dir, f), { force: true }); } catch { /* gone */ }
        fs.writeFileSync(file, JSON.stringify({ width, height, real: { width: real.width, height: real.height } }), { mode: 0o600 });
      } catch { /* the next click then asks for a screenshot */ }
    },
  };
}
