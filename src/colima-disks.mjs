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

function commandWords(s) {
  const words = [];
  let word = '', quote = '', active = false;
  const flush = () => { if (active) words.push(word); word = ''; active = false; };
  for (let i = 0; i < s.length; i++) {
    const c = s[i], next = s[i + 1];
    if (c === '\\' && quote !== "'" && next !== undefined && (quote !== '"' || /["\\$`\n]/.test(next))) {
      if (next !== '\n') { word += next; active = true; }
      i++; continue;
    }
    if (c === quote) { quote = ''; continue; }
    if (!quote && (c === '"' || c === "'")) { quote = c; active = true; continue; }
    if (!quote && /\s/.test(c)) {
      flush();
      if (c === '\n') words.push(';');
      continue;
    }
    if (!quote && /[;|&()<>]/.test(c)) {
      flush();
      let operator = c;
      while (/[;|&()<>]/.test(s[i + 1] || '\0')) operator += s[++i];
      words.push(operator); continue;
    }
    if (!quote && c === '#' && !active) {
      while (i + 1 < s.length && s[i + 1] !== '\n') i++;
      continue;
    }
    word += c; active = true;
  }
  flush();
  return words;
}
// Colima 0.10.3's start options: their values are not positional profile names.
const PROFILE_VALUES = new Set(('runtime r cpus c cpu cpu-type memory m disk d root-disk arch a hostname disk-image i port-forwarder ' +
  'network-mode network-interface vm-type t model-runner gateway-address editor mount V mount-type ssh-port kubernetes-version ' +
  'kubernetes-disable k3s-arg k3s-listen-port env dns n dns-host downloader').split(' '));
const PROFILE_SWITCHES = new Set(('activate foreground f force-disk-image template network-host-addresses network-address network-preferred-route ' +
  'vz-rosetta nested-virtualization z binfmt edit e save-config mount-inotify ssh-agent s ssh-config kubernetes k with-kubernetes ' +
  'force data json quiet q help h version verbose v very-verbose').split(' '));

function referencedProfiles(job, shell) {
  const profiles = [], args = Array.isArray(job.ProgramArguments) ? job.ProgramArguments.filter((s) => typeof s === 'string') : [];
  const sources = [[job.Program ?? args[0], ...args.slice(1)].filter((s) => typeof s === 'string')];
  if (shell) for (let i = 1; i < args.length; i++) {
    if (/^-[^-]*c|^--command$/.test(args[i - 1])) sources.push(commandWords(args[i]));
  }
  const add = (name, lima = false) => {
    if (typeof name === 'string' && NAME.test(name)) profiles.push(lima ? name.replace(/^colima-/i, '') : name);
  };
  const command = /(?:^|[/\\])(?:colima|limactl|lima)$/i;
  for (const words of sources) {
    let launcher, subcommand = '', positional = false, options = true, ambiguous = false, assignments = true, environment = false;
    for (let i = 0; i < words.length; i++) {
      const word = words[i];
      if (/^[;|&()]+$/.test(word)) {
        launcher = undefined; subcommand = ''; positional = ambiguous = environment = false; options = assignments = true;
        continue;
      }
      if (/^(?:&>|[<>])/.test(word)) { i++; continue; }
      if (/^\d+$/.test(word) && /^(?:&>|[<>])/.test(words[i + 1] || '')) { i += 2; continue; }
      if (assignments && environment) {
        if (/^(?:--unset|--chdir|--argv0)$/.test(word)) { i++; continue; }
        if (/^-[^-]/.test(word)) {
          for (let j = 1; j < word.length; j++) if ('uPCa'.includes(word[j])) {
            if (j === word.length - 1) i++;
            break;
          }
          continue;
        }
      }
      const assignment = word.match(/^([A-Za-z_][A-Za-z_0-9]*)=(.*)$/);
      if (assignments && assignment) {
        if (/^(COLIMA_PROFILE|LIMA_INSTANCE)$/.test(assignment[1])) add(assignment[2], assignment[1] === 'LIMA_INSTANCE');
        continue;
      }
      if (!launcher) {
        if (command.test(word)) {
          launcher = word; subcommand = /(?:^|[/\\])lima$/i.test(word) ? 'command' : ''; assignments = false;
        } else if (assignments && /(?:^|[/\\])env$/i.test(word)) {
          environment = true;
        } else if (!/(?:^|[/\\])(?:env|export|exec|command|nice|nohup|time|taskpolicy|arch|sudo|xargs)$/i.test(word) && !word.startsWith('-')) assignments = false;
        continue;
      }
      if (options && word === '--') { options = false; continue; }
      if (options && word.startsWith('-')) {
        if (word === '--profile') add(words[++i]);
        else if (word.startsWith('--profile=')) add(word.slice('--profile='.length));
        else if (/^-[^-]/.test(word)) {
          for (let j = 1; j < word.length; j++) {
            const flag = word[j], value = word.slice(j + 1).replace(/^=/, '');
            if (flag === 'p') { add(value || words[++i]); break; }
            if (PROFILE_VALUES.has(flag)) { if (!value) i++; break; }
            if (!PROFILE_SWITCHES.has(flag)) { ambiguous = true; break; }
          }
        }
        else {
          const flag = word.replace(/^--?/, '').split('=')[0];
          if (PROFILE_VALUES.has(flag)) { if (!word.includes('=')) i++; }
          else if (!PROFILE_SWITCHES.has(flag) && !word.includes('=')) ambiguous = true;
        }
        continue;
      }
      const lima = /(?:limactl|lima)$/i.test(launcher), multiple = lima && /^(stop|delete)$/.test(subcommand);
      if (!subcommand || (lima && subcommand === 'disk')) { subcommand = word.toLowerCase(); continue; }
      if (/^(command|completion|help|list|ls|version|info|schema|man|nerdctl|docker|kubectl)$/.test(subcommand)) continue;
      if (!positional || multiple || ambiguous) add(word, lima);
      positional = true;
    }
  }
  add(job.EnvironmentVariables?.COLIMA_PROFILE);
  add(job.EnvironmentVariables?.LIMA_INSTANCE, true);
  return profiles;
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
      const protectPath = (file, original) => {
        if (!path.isAbsolute(file)) return;
        const target = probe(() => reference(file));
        if (!target) result.incomplete = true;
        else if (original !== undefined) resolved.set(original, target);
      };
      const protectAssignedPath = (s) => {
        const equal = s.indexOf('='), value = s.slice(equal + 1).replace(/^~(?=\/|$)/, home);
        if (s.slice(0, equal) !== 'HOME' || value !== home) protectPath(value);
      };
      for (const s of strings) {
        if (s.includes('\0')) { result.incomplete = true; continue; }
        if (/[$`]/.test(s) || /^(?:~[^/]|\.{1,2}\/)/.test(s)) result.incomplete = true;
        const expanded = s.replace(/^~(?=\/|$)/, home);
        if (/colima|limactl|(?:^|[/\s])lima(?:$|[/\s])|(?:^|[/\s])docker(?:$|[/\s])/i.test(expanded)) {
          // Relevance refuses handoff, not measurement of every unrelated disk. Concrete references still protect paths.
          result.incomplete = true;
        }
        protectPath(expanded, s);
        if (/^(?:[a-zA-Z_][a-zA-Z0-9_]*|--[^=]+)=/.test(expanded)) {
          protectAssignedPath(expanded);
        }
      }
      const args = job.ProgramArguments;
      const shell = Array.isArray(args) && args.every((s) => typeof s === 'string') && ambiguousCommand(job, resolved);
      if (shell) {
        result.incomplete = true;
        for (let i = 1; i < args.length; i++) {
          if (!/^-[^-]*c|^--command$/.test(args[i - 1])) continue;
          for (const candidate of commandWords(args[i])) {
            const file = candidate.replace(/^~(?=\/|$)/, home);
            if (!path.isAbsolute(file) && file.includes('=')) protectAssignedPath(file);
            else protectPath(file);
          }
        }
      }
      for (const profile of referencedProfiles(job, shell)) {
        result.paths.push(path.join(root, '_lima', '_disks', `colima-${profile}`));
      }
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
