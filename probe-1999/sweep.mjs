import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
const [name, slow, days, fast] = process.argv.slice(2), mac = process.platform === 'darwin', H = os.homedir();
const pkg = path.join(execFileSync('npm', ['root', '-g'], { encoding: 'utf8' }).trim(), '@ouro.bot/housesitter'), version = JSON.parse(fs.readFileSync(`${pkg}/package.json`)).version;
const bin = `${pkg}/bin/housesitter.mjs`;
console.log('installed', pkg, version, '| says', execFileSync(process.execPath, [bin, '--version'], { encoding: 'utf8' }).trim());
const shared = '/private/tmp', own = mac ? fs.realpathSync(execFileSync('/usr/bin/getconf', ['DARWIN_USER_TEMP_DIR'], { encoding: 'utf8' }).trim()) : null, T = own ?? shared, MB = 1048576;
fs.mkdirSync(`${H}/.config/housesitter`, { recursive: true });
fs.writeFileSync(`${H}/.config/housesitter/config.json`, JSON.stringify({ disk_prune: { idle_agents: true, floor_gib: 1, repo_roots: [] } }));
const big = (dir, mb, file = 'payload.bin') => { const p = path.join(dir, file); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, Buffer.alloc(mb * MB, 7)); };
const git = (cwd, ...a) => { const r = spawnSync('/usr/bin/git', ['-c', 'user.name=p', '-c', 'user.email=p@example.com', '-c', 'init.defaultBranch=main', '-c', 'commit.gpgsign=false', ...a], { cwd, encoding: 'utf8' }); if (r.status) throw new Error(`git ${a}: ${r.stderr}`); return r.stdout; };
const pad = (i) => String(i).padStart(6, '0');
const hollow = (n, from = 0) => { for (let i = from; i < from + n; i++) { fs.mkdirSync(`${T}/posts-site-test-${pad(i)}/a`, { recursive: true }); fs.mkdirSync(`${T}/posts-site-test-${pad(i)}/b`); } };
const tiny = (n) => { for (let i = 0; i < n; i++) { fs.mkdirSync(`${T}/cfg-${pad(i)}`); fs.writeFileSync(`${T}/cfg-${pad(i)}/settings.json`, '{"a":1}\n'); } };
const crowd = { report: [24000, 12000, 0], growing: [24000, 12000, 0], checkouts: [12000, 6000, 200], small: [100, 50, 0] }[name];
hollow(crowd[0]); tiny(crowd[1]);
const work = `${H}/probe-git`; fs.mkdirSync(work, { recursive: true }); git(work, 'init', '--bare', 'far.git');
const clone = (dir) => { git(work, 'clone', '-q', `${work}/far.git`, dir); };
clone(`${work}/seed`); fs.writeFileSync(`${work}/seed/readme`, 'x'); git(`${work}/seed`, 'add', '.'); git(`${work}/seed`, 'commit', '-qm', 'one'); git(`${work}/seed`, 'push', '-q', 'origin', 'HEAD');
for (let i = 0; i < crowd[2]; i++) { const d = `${T}/repo-${pad(i)}`; fs.cpSync(`${work}/seed`, d, { recursive: true }); fs.writeFileSync(`${d}/unsaved`, 'mine'); }
// May go: big, old, nothing in them is anyone's unsaved work.
big(`${T}/zz-old-48`, 48); big(`${T}/zz-old-24`, 24); big(`${T}/zz-old-12`, 12); big(`${T}/zz-old-deep-30`, 30, 'a/b/c/d/payload.bin'); big(`${shared}/aa-old-shared-20`, 20);
clone(`${T}/zz-old-pushed-20`); big(`${T}/zz-old-pushed-20`, 20); git(`${T}/zz-old-pushed-20`, 'add', '.'); git(`${T}/zz-old-pushed-20`, 'commit', '-qm', 'two'); git(`${T}/zz-old-pushed-20`, 'push', '-q', 'origin', 'HEAD');
git(`${T}/zz-old-pushed-20`, 'remote', 'set-url', 'origin', 'https://github.com/ourostack/housesitter.git');
// Must stay.
big(`${T}/zz-keep-open`, 20); big(`${T}/zz-keep-recent`, 20); big(`${T}/zz-keep-changed`, 20);
clone(`${T}/zz-keep-unpushed`); big(`${T}/zz-keep-unpushed`, 20, 'mine.bin'); git(`${T}/zz-keep-unpushed`, 'add', '.'); git(`${T}/zz-keep-unpushed`, 'commit', '-qm', 'mine'); git(`${T}/zz-keep-unpushed`, 'remote', 'set-url', 'origin', 'https://github.com/ourostack/housesitter.git');
git(`${T}/zz-keep-changed`, 'init', '-q');
const holder = spawn('/bin/sleep', ['100000'], { stdio: [fs.openSync(`${T}/zz-keep-open/payload.bin`, 'r'), 'ignore', 'ignore'] });
const at = (d) => ['zz-old', 'zz-keep', 'aa-old'].some((p) => path.basename(d).startsWith(p));
const list = () => [shared, own].filter(Boolean).flatMap((r) => fs.readdirSync(r).map((n) => `${r}/${n}`)), left = (p) => list().filter((d) => path.basename(d).startsWith(p)).length;
console.log(`START v${version} | ${name}, ${slow} ms | empty ${left('posts-')} tiny ${left('cfg-')} checkouts ${left('repo-')} | ${list().filter(at).map((d) => path.basename(d)).join(' ')}`);
for (let day = 1; day <= Number(days); day++) {
  const ahead = 24 + day * 25, soon = new Date(Date.now() + (ahead - 2) * 3600000);
  if (name === 'growing' && day > 1) hollow(2400, 24000 + (day - 2) * 2400);
  fs.utimesSync(`${T}/zz-keep-recent/payload.bin`, soon, soon);
  const began = Date.now(), before = left('posts-');
  const r = spawnSync(process.execPath, [bin, 'build-sweep', '--if-due', '--json'], { encoding: 'utf8', maxBuffer: 1e9, timeout: 3600000, env: { PATH: '/usr/bin:/bin:/usr/sbin', HOME: H, NODE_OPTIONS: `--import=${process.cwd()}/slow.mjs`, FAST: fast, SLOW: slow, DAY: String(ahead), ROOTS: [shared, own].filter(Boolean).join(':') } });
  let j = {}; try { j = JSON.parse(r.stdout); } catch { console.log('NO JSON', r.status, r.stdout.slice(0, 600), r.stderr.slice(0, 1500)); }
  const kept = Object.entries(j.kept ?? {}).filter(([k]) => k.startsWith('temp folder')).map(([k, v]) => `${k.slice(13)}: ${v}`).join('; ');
  console.log(`DAY ${day} v${version} | ${name}, ${slow} ms | exit ${r.status} ${j.action} ${j.why ?? ''} | took ${((Date.now() - began) * Number(fast) / 60000).toFixed(1)} min by its clock | empty ${before} -> ${left('posts-')} | tiny ${left('cfg-')} | checkouts ${left('repo-')} | big ones gone today: ${(j.removed ?? []).map((x) => path.basename(x.dir)).filter((d) => at(d)).join(' ') || 'none'} | still there: ${list().filter(at).map((d) => path.basename(d)).join(' ')}`);
  console.log(`   kept: ${kept} | largest kept: ${(j.largest_kept ?? []).slice(0, 4).map((x) => `${path.basename(x.dir)} (${x.why})`).join(', ')}${r.stderr ? ` | said: ${r.stderr.slice(0, 300)}` : ''}`);
}
const odd = list().filter((d) => /housesitter-(removing|emptying)$/.test(d));
console.log(`END v${version} | ${name}, ${slow} ms | may go but still there: ${list().filter((d) => /^(zz|aa)-old/.test(path.basename(d))).map((d) => path.basename(d)).join(' ') || 'none'} | must stay, gone: ${['open', 'recent', 'changed', 'unpushed'].filter((k) => !fs.existsSync(`${T}/zz-keep-${k}`)).join(' ') || 'none'} | half done: ${odd.length}`);
holder.kill();
