// Every Node test file imports this first, so the suite is hermetic: each test process runs with a fresh temporary home,
// temp folder and XDG folders, and with no HOUSESITTER_*, SHEPHERD_*, DESK_*, XDG_*, GIT_* or npm_config_* setting
// inherited from the shell. Housesitter's and Shepherd's state, caches and config all resolve under that home, never
// the real Mac's. A tripwire refuses any write under the real home from this process (outside the checkout and the
// sandbox) and fails the file that tried it, even when the code under test swallows the error (as Shepherd's resume()
// record write does). The same rules for the Python tests live in test/hermetic.py.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';
import { after } from 'node:test';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const realHomes = [...new Set([process.env.HOME, os.userInfo().homedir].filter(Boolean).map((h) => path.resolve(h)))];
const realTmp = path.resolve(os.tmpdir());

export const sandbox = fs.realpathSync(fs.mkdtempSync(path.join(realTmp, 'hs-')));
const home = path.join(sandbox, 'home');
const tmp = path.join(sandbox, 'tmp');
for (const dir of [home, tmp]) fs.mkdirSync(dir);

// GIT_* too: a git hook's GIT_DIR would aim a test's git at this checkout, and inherited GIT_CONFIG_* at a signer. And
// npm_config_*: under `npm test`, npm hands its children the real ~/.npm as npm_config_cache, and a test's npm used it.
for (const key of Object.keys(process.env)) if (/^(HOUSESITTER_|SHEPHERD_|DESK_|XDG_|GIT_|npm_config_)/i.test(key)) delete process.env[key];
Object.assign(process.env, {
  HOME: home,
  TMPDIR: tmp,
  XDG_CONFIG_HOME: path.join(home, '.config'),
  XDG_CACHE_HOME: path.join(home, '.cache'),
  XDG_STATE_HOME: path.join(home, '.local', 'state'),
  XDG_DATA_HOME: path.join(home, '.local', 'share'),
});
export { realHomes };

const within = (p, dir) => p === dir || p.startsWith(dir + path.sep);
const allowed = [repo, sandbox];
export const underRealHome = (p) => realHomes.some((h) => within(p, h)) && !allowed.some((a) => within(p, a));

// Writes that reached (and were refused at) the real home; the guard test clears the one it makes on purpose.
export const realWrites = [];

const toPath = (p) => {
  if (typeof p === 'string') return path.resolve(p);
  if (p instanceof URL) return p.protocol === 'file:' ? path.resolve(fileURLToPath(p)) : null;
  if (Buffer.isBuffer(p)) return path.resolve(p.toString());
  return null;
};
const opensForWrite = (flags) => (typeof flags === 'number'
  ? (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_APPEND)) !== 0
  : flags != null && /[wa+]/.test(String(flags)));
const refuse = (name, args, at) => {
  for (const i of at) {
    const p = toPath(args[i]);
    if (p && underRealHome(p)) {
      realWrites.push(`${name} ${p}`);
      return Object.assign(new Error(`a test tried to write under the real home: ${name} ${p}`), { code: 'EACCES', path: p });
    }
  }
  return null;
};

// name: the argument positions that are destinations.
const WRITES = {
  writeFile: [0], appendFile: [0], mkdir: [0], mkdtemp: [0], rename: [0, 1], rm: [0], rmdir: [0], unlink: [0],
  copyFile: [1], cp: [1], symlink: [1], link: [1], truncate: [0], utimes: [0], chmod: [0], chown: [0],
};
const wrap = (target, name, at, kind) => {
  const orig = target[name];
  if (typeof orig !== 'function') return;
  target[name] = function (...args) {
    const err = name === 'open' || name === 'openSync' || name === 'createWriteStream'
      ? (name === 'createWriteStream' || opensForWrite(args[1]) ? refuse(name, args, at) : null)
      : refuse(name, args, at);
    if (err) {
      if (kind === 'promise') return Promise.reject(err);
      if (kind === 'callback' && typeof args.at(-1) === 'function') { process.nextTick(args.at(-1), err); return undefined; }
      throw err;
    }
    return orig.apply(this, args);
  };
};
for (const [name, at] of Object.entries({ ...WRITES, open: [0] })) {
  wrap(fs, `${name}Sync`, at, 'sync');
  wrap(fs, name, at, 'callback');
  wrap(fs.promises, name, at, 'promise');
}
wrap(fs, 'createWriteStream', [0], 'sync');
syncBuiltinESMExports();

after(() => {
  fs.rmSync(sandbox, { recursive: true, force: true });
  if (realWrites.length) throw new Error(`tests wrote under the real home (refused): ${realWrites.join('; ')}`);
});
