import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';

const NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;
const same = (a, b) => a && b && ['dev', 'ino', 'birthtimeNs'].every((k) => a[k] === b[k]);
const stat = (file) => fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
const createdGrants = new Map(), consumedGrants = new Set();
export const colimaDiskIdentity = (data) => ['dev', 'ino', 'birthtimeNs'].map((k) => String(data[k])).join(':');
export const throwawayGrantAvailable = (grant) => {
  const key = colimaDiskIdentity(grant);
  return !createdGrants.has(key) || (createdGrants.get(key) === grant && !consumedGrants.has(key));
};
export const consumeThrowawayGrant = (grant) => {
  const key = colimaDiskIdentity(grant);
  if (createdGrants.get(key) === grant) consumedGrants.add(key);
};

// Creation and designation are one operation; there is deliberately no "mark existing" API.
export async function createThrowawayColimaProfile({ root, profile, create }) {
  if (typeof root !== 'string' || !path.isAbsolute(root) || typeof profile !== 'string' || !NAME.test(profile) ||
      /^(default|colima)$/i.test(profile) || /vault/i.test(profile) || typeof create !== 'function') {
    throw new Error('Use an absolute Colima root, a new non-default test profile and a create callback.');
  }
  const lima = path.join(root, '_lima'), disks = path.join(lima, '_disks');
  const parents = [root, lima, disks].map((p) => [p, stat(p)]);
  const device = parents[0][1]?.dev;
  if (parents.some(([, s]) => !s?.isDirectory() || s.dev !== device)) {
    throw new Error('Colima parents must be real directories on one device; prepare an isolated test root first.');
  }
  const name = `colima-${profile}`, dir = path.join(disks, name), file = path.join(dir, 'datadisk');
  const instances = [path.join(root, profile), path.join(root, name), path.join(lima, profile), path.join(lima, name)];
  // Also reject a differently cased name on case-sensitive test filesystems.
  for (const parent of [root, lima, disks]) {
    if (fs.readdirSync(parent).some((n) => [profile.toLowerCase(), name.toLowerCase()].includes(n.toLowerCase()))) {
      throw new Error('This profile or disk already exists. Choose a new test name; a name is not permission.');
    }
  }
  const began = BigInt(Date.now()) * 1000000n;
  await create(profile);
  const folder = stat(dir), data = stat(file);
  if (parents.some(([p, before]) => !same(before, stat(p))) ||
      !instances.some((p) => stat(p)?.isDirectory()) || !folder?.isDirectory() || folder.dev !== device ||
      !data?.isFile() || data.dev !== device || data.nlink !== 1n ||
      ['dev', 'ino', 'birthtimeNs'].some((k) => typeof data[k] !== 'bigint' || data[k] <= 0n) ||
      data.birthtimeNs < began || fs.readdirSync(dir).some((n) => !['datadisk', 'in_use_by'].includes(n))) {
    throw new Error('Creation could not bind permission to a new test disk. Keep the profile and disk; inspect the creation result.');
  }
  if (!same(data, stat(file))) throw new Error('The test disk changed during designation. Keep it and inspect the creation result.');
  const grant = Object.freeze({ profile, disposable: true, dev: data.dev, ino: data.ino, birthtimeNs: data.birthtimeNs });
  createdGrants.set(colimaDiskIdentity(grant), grant);
  return grant;
}

export function readColimaJob(file, until) {
  const timeout = Math.min(5000, until - Date.now());
  if (timeout <= 0) return null;
  const r = spawnSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', file], {
    encoding: 'utf8', timeout, maxBuffer: 1024 * 1024,
  });
  if (r.status !== 0 || r.error) return null;
  try { return JSON.parse(r.stdout); } catch (e) {
    if (!(e instanceof SyntaxError)) throw e;
    return null;
  }
}

export function colimaJobProtection({ home, root, dirs, readJob, stat, until, paths = [] }) {
  const result = { paths: [...paths], incomplete: false, evidence: '' }, observed = [], checks = [];
  const snapshot = (s) => ['dev', 'ino', 'birthtimeNs', 'ctimeNs', 'mtimeNs', 'size', 'nlink'].map((k) => String(s[k]));
  const unchanged = (p, s) => JSON.stringify(snapshot(s)) === JSON.stringify(snapshot(stat(p) || {}));
  const reference = (file) => {
    const identity = (p) => {
      const s = stat(p);
      return s ? [String(s.dev), String(s.ino), String(s.birthtimeNs), s.isSymbolicLink() ? fs.readlinkSync(p) : null] : null;
    };
    const chain = [];
    for (let p = file; ; p = path.dirname(p)) {
      chain.push([p, identity(p)]);
      if (p === path.dirname(p)) break;
    }
    const existing = chain.find(([, s]) => s);
    if (!existing) return false;
    const resolved = path.resolve(fs.realpathSync.native(existing[0]), path.relative(existing[0], file));
    result.paths.push(file, resolved);
    observed.push(['reference', file, resolved, chain]);
    checks.push(() => chain.every(([p, s]) => JSON.stringify(identity(p)) === JSON.stringify(s)) &&
      path.resolve(fs.realpathSync.native(existing[0]), path.relative(existing[0], file)) === resolved);
    return true;
  };
  for (const dir of dirs) {
    if (Date.now() >= until) return null;
    const before = stat(dir);
    observed.push([dir, before ? snapshot(before) : null]);
    checks.push(() => before ? unchanged(dir, before) : !stat(dir));
    if (!before) continue;
    if (!before.isDirectory() || !stat(path.dirname(dir))?.isDirectory()) return null;
    const names = fs.readdirSync(dir).filter((n) => n.endsWith('.plist')).sort();
    for (const name of names) {
      if (Date.now() >= until) return null;
      const file = path.join(dir, name), beforeFile = stat(file);
      if (!beforeFile?.isFile()) return null;
      const job = readJob(file, until);
      if (!job) { result.incomplete = true; observed.push([file, snapshot(beforeFile), null]); continue; }
      checks.push(() => unchanged(file, beforeFile));
      if (typeof job !== 'object' || Array.isArray(job) || typeof job.Label !== 'string' || !job.Label ||
          (job.Program !== undefined && (typeof job.Program !== 'string' || !path.isAbsolute(job.Program))) ||
          (job.ProgramArguments !== undefined && (!Array.isArray(job.ProgramArguments) || !job.ProgramArguments.length ||
            job.ProgramArguments.some((s) => typeof s !== 'string'))) ||
          (!job.Program && !path.isAbsolute(job.ProgramArguments?.[0] || '')) ||
          (job.WorkingDirectory !== undefined && (typeof job.WorkingDirectory !== 'string' || !path.isAbsolute(job.WorkingDirectory))) ||
          (job.EnvironmentVariables !== undefined && (!job.EnvironmentVariables || typeof job.EnvironmentVariables !== 'object' ||
            Array.isArray(job.EnvironmentVariables) || Object.values(job.EnvironmentVariables).some((s) => typeof s !== 'string')))) return null;
      const strings = [];
      const collect = (v) => {
        if (typeof v === 'string') { strings.push(v); return true; }
        if (typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))) return true;
        if (!v || typeof v !== 'object') return false;
        return Object.entries(v).every(([k, x]) => { strings.push(k); return collect(x); });
      };
      if (!collect(job) || strings.some((s) => /[$`]/.test(s) || /^(?:~[^/]|\.{1,2}\/)/.test(s)) ||
          (/^(?:ba|z|k|da)?sh$/.test(path.basename(job.Program || job.ProgramArguments[0])) &&
            job.ProgramArguments?.includes('-c'))) return null;
      for (const s of strings) {
        const expanded = s.replace(/^~(?=\/|$)/, home);
        if (/colima|limactl|(?:^|[/\s])lima(?:$|[/\s])|(?:^|[/\s])docker(?:$|[/\s])/i.test(expanded)) {
          // A job may invoke a script or choose a profile indirectly. Relevant jobs never vouch for an orphan.
          result.paths.push(root);
        }
        if (path.isAbsolute(expanded) && !reference(expanded)) return null;
      }
      if (!unchanged(file, beforeFile)) return null;
      observed.push([file, snapshot(beforeFile), job]);
    }
    if (!unchanged(dir, before)) return null;
  }
  if (Date.now() >= until || !checks.every((check) => check())) return null;
  result.evidence = createHash('sha256').update(JSON.stringify(observed)).digest('hex');
  return result;
}
