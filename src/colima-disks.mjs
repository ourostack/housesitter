import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';

const NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;
const SHELL = /(?:^|\/)(?:ba|z|k|da|fi|tc|c)?sh$/i;
const LAUNCHER = /\/(?:env|nice|nohup|time|taskpolicy|arch|sudo|xargs)$/i;
const same = (a, b) => a && b && ['dev', 'ino', 'birthtimeNs'].every((k) => a[k] === b[k]);
const stat = (file) => fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
export const colimaProbeError = (e) => e.syscall || e.code === 'ERR_ACCESS_DENIED' || Object.hasOwn(os.constants.errno, e.code);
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

// Follow explicit executable paths only. A wrapper that needs PATH lookup or option parsing cannot clear a disk.
function ambiguousCommand(job, resolved) {
  const args = job.ProgramArguments;
  if (!args?.some((s) => /^-[^-]*c/.test(s) || s === '--command')) return false;
  let program = job.Program ?? args[0];
  for (let i = 1; i <= args.length; i++) {
    const target = resolved.get(program);
    if (!target || SHELL.test(program) || SHELL.test(target)) return true;
    if (!LAUNCHER.test(target)) return false;
    program = args[i];
  }
  return true;
}

export function colimaJobProtection({ home, root, dirs, readJob, stat, until, paths = [] }) {
  const result = { paths: [...paths], incomplete: !dirs.length, evidence: '' }, observed = [], checks = [];
  // An unreadable job rules out handoff, but other jobs can still identify protected paths for the report.
  const probe = (read) => {
    try { return read(); } catch (e) {
      if (!colimaProbeError(e)) throw e;
      result.incomplete = true;
      return null;
    }
  };
  const snapshot = (s) => ['dev', 'ino', 'birthtimeNs', 'ctimeNs', 'mtimeNs', 'size', 'nlink'].map((k) => String(s[k]));
  const unchanged = (p, s) => JSON.stringify(snapshot(s)) === JSON.stringify(snapshot(stat(p) || {}));
  const reference = (file) => {
    result.paths.push(file);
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
    result.paths.push(resolved);
    observed.push(['reference', file, resolved, chain]);
    checks.push(() => chain.every(([p, s]) => JSON.stringify(identity(p)) === JSON.stringify(s)) &&
      path.resolve(fs.realpathSync.native(existing[0]), path.relative(existing[0], file)) === resolved);
    return resolved;
  };
  for (const dir of dirs) {
    if (Date.now() >= until) return null;
    const before = probe(() => stat(dir));
    if (!before?.isDirectory() || !probe(() => stat(path.dirname(dir)))?.isDirectory()) { result.incomplete = true; continue; }
    observed.push([dir, snapshot(before)]);
    checks.push(() => unchanged(dir, before));
    const names = probe(() => fs.readdirSync(dir));
    if (!names) continue;
    for (const name of names.filter((n) => n.endsWith('.plist')).sort()) {
      if (Date.now() >= until) return null;
      const file = path.join(dir, name), beforeFile = probe(() => stat(file));
      if (!beforeFile?.isFile()) { result.incomplete = true; continue; }
      const job = probe(() => readJob(file, until));
      if (!job || typeof job !== 'object' || Array.isArray(job)) { result.incomplete = true; continue; }
      checks.push(() => unchanged(file, beforeFile));
      if (typeof job.Label !== 'string' || !job.Label ||
          (job.Program !== undefined && (typeof job.Program !== 'string' || !path.isAbsolute(job.Program))) ||
          (job.ProgramArguments !== undefined && (!Array.isArray(job.ProgramArguments) || !job.ProgramArguments.length ||
            job.ProgramArguments.some((s) => typeof s !== 'string'))) ||
          (!job.Program && !path.isAbsolute(job.ProgramArguments?.[0] || '')) ||
          (job.WorkingDirectory !== undefined && (typeof job.WorkingDirectory !== 'string' || !path.isAbsolute(job.WorkingDirectory))) ||
          (job.EnvironmentVariables !== undefined && (!job.EnvironmentVariables || typeof job.EnvironmentVariables !== 'object' ||
            Array.isArray(job.EnvironmentVariables) || Object.values(job.EnvironmentVariables).some((s) => typeof s !== 'string')))) result.incomplete = true;
      const strings = [], resolved = new Map();
      const collect = (v) => {
        if (typeof v === 'string') { strings.push(v); return; }
        if (typeof v === 'boolean' || Number.isFinite(v)) return;
        if (!v || typeof v !== 'object') { result.incomplete = true; return; }
        for (const [k, x] of Object.entries(v)) {
          // The sweep sets HOME. Only this default environment value describes the user, not a path the job uses.
          if (v === job.EnvironmentVariables && k === 'HOME' && x === home) continue;
          strings.push(k);
          collect(x);
        }
      };
      collect(job);
      for (const s of strings) {
        if (s.includes('\0')) { result.incomplete = true; continue; }
        if (/[$`]/.test(s) || /^(?:~[^/]|\.{1,2}\/)/.test(s)) result.incomplete = true;
        const expanded = s.replace(/^~(?=\/|$)/, home);
        if (/colima|limactl|(?:^|[/\s])lima(?:$|[/\s])|(?:^|[/\s])docker(?:$|[/\s])/i.test(expanded)) {
          // A job may invoke a script or choose a profile indirectly. Relevant jobs never vouch for an orphan.
          result.paths.push(root);
        }
        if (!path.isAbsolute(expanded)) continue;
        const target = probe(() => reference(expanded));
        if (!target) result.incomplete = true;
        else resolved.set(s, target);
      }
      if (!result.incomplete && ambiguousCommand(job, resolved)) result.incomplete = true;
      if (!probe(() => unchanged(file, beforeFile))) result.incomplete = true;
      observed.push([file, snapshot(beforeFile), job]);
    }
    if (!probe(() => unchanged(dir, before))) result.incomplete = true;
  }
  if (Date.now() >= until) return null;
  const stillCurrent = () => checks.every((check) => check());
  if (!result.incomplete && probe(stillCurrent)) {
    result.evidence = createHash('sha256').update(JSON.stringify(observed)).digest('hex');
    result.stillCurrent = stillCurrent;
  } else result.incomplete = true;
  return result;
}
