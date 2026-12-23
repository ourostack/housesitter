// Pictures of a Mac's screen, saved for whoever asked. They can show its owner's mail, so none is kept: each is deleted
// KEEP_MS after it was taken, by the next one saved or by the calendar-jobs job, whichever comes first.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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
