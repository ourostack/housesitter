// `housesitter restart-copilot --disk-prune`: keep free space above a floor (20% of the volume by default) with no model turns and
// nothing for an agent to remember. launchd runs one pass every ten minutes; a pass does nothing while free space is above
// the floor. Below it, it reclaims safe classes in this order and stops once free space is back at floor + 5% of the volume:
//   1. caches that rebuild themselves (npm, pip, Go, pnpm, Playwright, gh), except one a running process has open or one a
//      pass removed that came back within a week: that one is in use, and removing it again only buys a download
//   1a. lane build output: the Rust `target` folders (`**/engine/target`, or any `target` holding CACHEDIR.TAG) inside a lane checkout
//      (`/Volumes/LaneWork/work`, `~/.lane/work`, `~/.lane/work.noindex`) whose run is stopped (its `~/.lane/runs/<run>/copilot.pid` is
//      missing or names a dead process) and that no process has open; source, `.git`, worktrees and run state stay (see `reclaimLane`)
//   1b. landed worktrees: a linked git worktree anywhere (under ~/code, the desk, the CIT workspace) whose work is already on
//      the default branch on origin, with nothing uncommitted or untracked, nothing changed for 24 hours, no live process
//      or app session in it (one hour, not 24, in the margin above the floor: `nearQuiet`); removed with `git worktree remove` and logged with its size (see `landedWorktreeKeep`)
//   2. thin: a worktree whose session Shepherd reports idle (never busy) is made sparse with the repository's own
//      .github/scripts/lean-worktree.sh (images, video, audio and bundles leave the working tree and stay in Git;
//      modified and untracked files stay where they are)
//   3. the heavy parts (files/, images/) of a session the app no longer lists and nobody has touched for a week: its
//      history stays, compressed; a git checkout in it with unsaved work is saved under ~/AgentBundles/disk-rescue first
//   4. linked git worktrees (the app's own, and the ones agents keep under ~/code): a worktree goes only if no unarchived
//      app session has it, no running process has a file open under it, nothing in it changed in 24 hours, and it is not
//      something launchd runs from. A name never qualifies one. Unsaved work is saved to a bundle first.
//   5. agents' scratch under /private/tmp and in the per-user temp folder ($TMPDIR, /private/var/folders/*/*/T): an entry
//      I own that nothing has changed or opened for 24 hours (Apple's own com.apple.* entries are not ours)
//   5b. loose agent work under ~/code that is not a git checkout (art hunts, scratch folders, downloads): a folder with no
//      .git inside it that nothing has changed or opened for 3 days; a busy folder is looked into one level down
//   6. full clones agents left under ~/code or in a session's files/ that hold nothing Git does not: clean, no stash, no
//      second worktree, every branch on a remote, nothing open, untouched for 3 days (a clone is one `git clone` away)
//   7. the history of a session the app no longer lists, compressed, never deleted
//   Every pass, whatever the free space and in safe mode too, the worktree-hygiene stage (worktree-hygiene.mjs) archives finished
//   idle sessions, removes finished worktrees and deletes merged local branches, each only once proven saved and finished.
//   Apart from it, the free-space check is the whole of an ordinary pass (about a second). The slow retention below walks the session
//   folders, so it runs at most once an hour (`retainEvery`), above the floor too, and under the floor it runs after the
//   reclaiming stages, never before them: the history of an archived session, compressed by Shepherd's compressHistory,
//   which refuses a live or open one (a finished history loses nothing, so it waits for nothing); files/ of an archived
//   session untouched for 72 h; gh cache entries older than 24 h (see `archivedQuiet`); the leaked code-sign clones of
//   Chromium browsers (see `leakedCloneQuiet`); whole session folders untouched for 14 days (known/archived), or for
//   `unlistedSessionQuiet` (48 h by default, `disk_prune.unlisted_session_quiet_hours`) when the app never knew the session;
//   idle Rust build outputs including standalone Cargo target directories where agents keep work and dead-PID `.seeding-`/`.gone-`
//   leftovers under ~/.cache/tandem-engine-target; the daily breakdown.
//   Every pass records how long each phase took.
// Each hour it records free space in a ledger; each day it measures where the bytes are and says which sources grew,
// so the cause gets fixed and not only the symptom. A pass that finds nothing safe, or ends still under the floor, rests
// an hour before it scans again (under 50 GiB free every pass runs, and so does one that finds free space fell by more than `dropBytes` since the rest began).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { archive, compressHistory, deps as shepherdDeps, readTail } from '@ouro.bot/shepherd';
import { realDeps, snapshot, stateDir } from './copilot-app.mjs';
import { iso, readJson, realTell, writeJson } from './recovery.mjs';
import { withBlock } from './lean-hook.mjs';
import { sessionIndex } from './session-index.mjs';
import { hygiene, hygieneSettings, realHygieneDeps, sessionWaits } from './worktree-hygiene.mjs';
import { maintainPacks } from './git-packs.mjs';
import { previewStopped, shareWorktreeFiles } from './share-files.mjs';
import { compressIdleSessions } from './compress-sessions.mjs';
import { sessionImages, sweepSessionImages } from './session-images.mjs';
import { sharedCargoTarget, trimSharedCargoTarget } from './shared-cargo-target.mjs';
import { ASIDE, checkoutWork, EMPTYING, inTurn, isXcodeOutput, namedBy, NO_TIME, NOT_OURS, oneAtATime, SAVE, sweepIdleScratch, sweepIdleSimulators, SMALL } from './idle-agents.mjs';
import { colimaDiskIdentity, colimaJobProtection, colimaProbeError, consumeThrowawayGrant, readColimaJob, throwawayGrantAvailable } from './colima-disks.mjs';

export const DP = {
  // Free space below which a pass starts reclaiming is a share of the volume (the old backlog bar: keep it under 80% full),
  // not a fixed 500 GiB: on a 926 GiB disk that bar can never be met, so every pass was under it and cleared caches.
  floorPct: 0.2,
  safeMode: false, // a host's `disk_prune.safe_mode` limits a pass to regenerable caches, compressed histories and logs, and verified landed worktrees
  agencyLogQuiet: 24 * 3600000, // a closed Agency .log is gzipped in place only after this long untouched
  keepUnsaved: false, // a host's `disk_prune.keep_unsaved` keeps a worktree with unsaved work instead of saving it under ~/AgentBundles
  marginPct: 0.05, // it stops once free space is floor + this share
  floorFallback: 500 * 1073741824, // used only when the volume's size is unknown
  marginFallback: 50 * 1073741824,
  scratchQuiet: 3 * 3600000, // temp scratch is churned all day, so a full day of quiet would never come
  safeScratchQuiet: 6 * 3600000, // in safe mode, /private/tmp scratch goes only after this long untouched (and closed, and saved)
  openSnapshotFresh: 10000, // in safe mode, a scratch folder is removed only against a list of open files taken this recently
  // Chromium browsers (Edge, Chrome) clone their own app bundle (about 1 GiB) into $TMPDIR/../X/<bundle id>.code_sign_clone/
  // for a signature check at launch, and delete the clone when they exit. A browser that is killed (a headless launch ended
  // by SIGKILL, a crash) leaves it behind. APFS copies can share almost all their blocks with the installed browser, so
  // their allocated size is not reclaimable space. A running browser keeps
  // its clone open, so one nothing has open that is also this quiet is a leak, and it goes on every pass, above the floor too.
  leakedCloneQuiet: 3600000,
  // macOS's on-device intelligence pipelines (Embedding, Keyphrase and the like) queue what apps donate to Spotlight (Outlook mail
  // above all) as hard-linked journals under ~/Library/Metadata/CoreSpotlight/DocumentProcessing/PipelineStorage/*/Journals, and
  // on a busy Mac they are never drained: about 2 GiB a day, 50 GiB in a month. They share no files with the Spotlight index, so
  // search keeps working without them. A journal nothing has written for this long, and that no process has open, goes every
  // retention pass, safe mode included, and each one is listed in the pass log.
  spotlightJournalAge: 3 * 24 * 3600000,
  quiet: 24 * 3600000, // a worktree or history changed within this is never touched
  nearQuiet: 3600000, // within `margin` above the floor, a landed worktree needs only this much quiet (every other gate holds)
  deadQuiet: 2 * 24 * 3600000, // the heavy parts of an unlisted session go only after this long untouched
  minHistory: 20 * 1048576, // smaller histories are not worth compressing
  nag: 24 * 3600000, // how often "still under the floor" may be said
  idleSessionQuiet: 3 * 24 * 3600000, // a listed session's regenerable files go only after the whole session folder was untouched this long
  junkQuiet: 3 * 24 * 3600000, // loose non-git work under ~/code goes only after this long untouched
  cloneQuiet: 3 * 24 * 3600000, // a full clone is removed only after this long untouched
  oldSessionQuiet: 14 * 86400000, // a whole session folder goes after this long untouched (no live pid, not running, no automation, no checkout in it)
  unlistedSessionQuiet: 48 * 3600000, // ...or after this long when the app never knew the session (no live pid, no open files, no checkout, no AgentBundles/protected files)
  scratchSessionQuiet: 72 * 3600000, // ...or after this long when the app never knew the session and its working folder was a temp folder (a headless run)
  scratchFilesBudget: 5 * 60000, // each stage that removes a session's `files/` ends after this; the next pass goes on from there
  oldSessionBudget: 8 * 60000, // the old-session stage ends after this; the rest wait for the next pass
  openSnapshotAge: 15000, // the old-session stage takes a fresh lsof of the whole machine when its last one is older than this
  idleScratchQuiet: 72 * 3600000, // files/ of any session (listed or not) with no git checkout in it goes after this long untouched
  archivedQuiet: 72 * 3600000, // an archived session's files/ scratch goes only after its whole folder was untouched this long
  ghLookups: 25, // `gh pr list` calls one pass may spend asking whether a branch's PR merged
  ghCacheMaxAge: 24 * 3600000, // an entry in gh's HTTP response cache older than this goes
  retainEvery: 3600000, // the session-folder retention and the breakdown run at most this often; a pass between them only checks free space
  rest: 3600000, // after a pass that found nothing safe, or that ended still under the floor, the next scan waits this long
  urgent: 50 * 1073741824, // below this much free space a pass never rests
  cacheBack: 7 * 24 * 3600000, // a cache a pass removed that is back within this long is in use, and is kept
  ledgerEvery: 55 * 60000, // free space is recorded about hourly
  breakdownEvery: 24 * 3600000, // where the bytes are is measured daily
  dropBytes: 3 * 1073741824, // free space down by more than this since the previous pass measures where the bytes are at once
  triggerEvery: 6 * 3600000, // but a fall-triggered measurement runs at most this often: it walks ~/Library and home for most of an hour, and on a busy machine free space falls by `dropBytes` nearly every hour
  growRow: 1073741824, // a pass row names the roots whose growth since the last measurement is more than this
  gitRead: 60000, // every read-only git a pass spawns is killed after this; a git that did not answer is "unknown", and its worktree is kept
  gitRemove: 600000, // `git worktree remove` is given longer: it deletes a whole tree
  agencyLogBudget: 5 * 60000, // the log stage starts no more logs after this, biggest logs first, so it cannot use the whole pass
  agencyLogBatch: 200, // logs share a list of open files this many at a time: one lsof costs seconds on a loaded Mac
  agencyLogSpare: 1073741824, // a batch's copies are swapped in early when less than this would stay free (half of what is free, on a fuller disk)
  agencyLogLeftover: 3600000, // what another pass left beside a log is put right once that pass has ended, or after this: no pass runs that long
  buildOutputQuiet: 2 * 3600000, // a build folder goes only after nothing in its checkout changed for this long
  sharedBuildQuiet: 2 * 3600000, // in the one Rust build folder cargo's config shares between checkouts, a build goes after this long unwritten
  sharedPublishedQuiet: 7 * 24 * 3600000, // ... and one of a published crate, which serves every checkout, after this
  safeBuildOutputQuiet: 24 * 3600000, // in safe mode, standalone Cargo target folders wait this long untouched
  buildSearchBudget: 8 * 60000, // finding build output ends after this: with a thousand checkouts on a loaded Mac it took five minutes
  buildOutputBudget: 5 * 60000, // removing what it found then ends after this, however long the search took; the rest wait for the next pass
  // `housesitter build-sweep` (only the build-output stage) runs daily, and on every pass of its job under the floor, with this shorter quiet.
  buildSweepLowQuiet: 30 * 60000,
  sessionScratchQuiet: 6 * 3600000, // under the floor, a Claude session's scratch goes once it and the transcript were untouched this long
  buildSweepEvery: 24 * 3600000,
  idleAgents: false, // opt-in: build-sweep also judges each build folder, each scratch folder of a session and each folder in the temp folders by itself, so an idle agent keeps none of them (idle-agents.mjs)
  idleSimulators: false, // opt-in: build-sweep also deletes simulators somebody made that nobody used for `idleAgentQuiet`
  sessionImages: false, // opt-in: build-sweep also removes disk images finished Copilot sessions left (session-images.mjs)
  sessionImageQuiet: 6 * 3600000, // the image and its session's history must both be unchanged this long
  idleAgentQuiet: 24 * 3600000, // ... once nothing in that folder changed for this long
  buildSweepBudget: 30 * 60000, // one build-sweep, all its stages together
  buildSweepStage: 5 * 60000, // ... of which each stage after the build output is left at least this much, so a slow one can't use up the time of those after it
  buildSweepGrace: 60000, // what a stage began may go on this long past its end; after that nothing more is asked, and an unfinished check keeps the folder
  buildSweepHardStop: 75 * 60000, // every stage using all its extra time ends within an hour, so a build-sweep still running after this is stuck: sweepHardStop records it and ends the process
  keptMeasure: 60000, // at its end a build-sweep spends this long measuring what it kept, to name the largest
  pruneWorktreePools: false, // opt-in for stage 1b (`reclaimLanded`) to also inspect non-reserved worktrees under tandem-wt.noindex and ~/.copilot/copilot-worktrees
  pruneUserTemp: false, // opt-in for safe mode to also reclaim quiet (24 h), closed, saved scratch in the per-user temp folder ($TMPDIR)
  safeUserTempQuiet: 24 * 3600000, // in safe mode with pruneUserTemp, $TMPDIR scratch waits a full day untouched
  shareWorktreeFiles: false, // opt-in: identical files in idle linked worktrees share their disk blocks (share-files.mjs)
  compressIdleSessions: false, // opt-in: macOS stores the event logs of idle Copilot sessions compressed, in place (compress-sessions.mjs)
  scratchBudget: 3 * 60000, // the scratch stage ends after this; the rest wait for the next pass
  passDeadline: 20 * 60000, // a pass records what it finished and ends after this, so launchd can start the next one
  breakdownBudget: 15 * 60000, // the breakdown's du walk stops after this; the roots it didn't reach are named, not counted as empty
  hangAfter: 60 * 60000, // a pass still running after this is stuck on a call that never returns: hangGuard records it and ends the process
};

const GIB = 1073741824;
export const gib = (b) => `${(b / GIB).toFixed(1)} GiB`;

// `disk_prune` in the host config: { floor_gib, keep_unsaved, safe_mode, unlisted_session_quiet_hours, prune_worktree_pools, prune_user_temp, share_worktree_files, compress_idle_sessions, idle_agents, idle_simulators, session_images, hygiene }.
// `disk_prune.repo_roots`: the folders whose repositories' worktrees the build-output stage searches; ~ is the home folder. Anything else keeps the default.
export const repoRootsOf = (cfg = {}, home = os.homedir()) => (Array.isArray(cfg?.repo_roots) && cfg.repo_roots.every((d) => typeof d === 'string') ? { repoRoots: cfg.repo_roots.map((d) => d.replace(/^~(?=\/|$)/, home)) } : {});

export function diskPruneSettings(cfg = {}) {
  const c = cfg && typeof cfg === 'object' ? cfg : {};
  const pos = (v) => (Number(v) > 0 ? Number(v) : null);
  const floorGib = pos(c.floor_gib);
  const unlistedHours = pos(c.unlisted_session_quiet_hours);
  return {
    ...(floorGib != null ? { floor: floorGib * GIB } : {}),
    ...(c.keep_unsaved ? { keepUnsaved: true } : {}),
    ...(c.safe_mode ? { safeMode: true } : {}),
    ...(unlistedHours != null ? { unlistedSessionQuiet: unlistedHours * 3600000 } : {}),
    ...(c.prune_worktree_pools ? { pruneWorktreePools: true } : {}),
    ...(c.prune_user_temp ? { pruneUserTemp: true } : {}),
    ...(c.share_worktree_files === true ? { shareWorktreeFiles: true } : {}),
    ...(c.compress_idle_sessions === true ? { compressIdleSessions: true } : {}),
    ...(c.idle_agents === true ? { idleAgents: true } : {}),
    ...(c.idle_simulators === true ? { idleSimulators: true } : {}),
    ...(c.session_images === true ? { sessionImages: true } : {}),
    hygiene: hygieneSettings(c.hygiene),
  };
}

// Caches that cost every lane minutes of download to rebuild: kept unless free space is urgent.
export const COSTLY_CACHES = ['Library/Caches/ms-playwright'];
export const floorOf = (t, size) => t.floor ?? (size ? Math.round(size * t.floorPct) : t.floorFallback);
export const marginOf = (t, size) => t.margin ?? (size ? Math.round(size * t.marginPct) : t.marginFallback);

// Ignored entries a build or OS puts back (any depth): never counted as unsaved work.
const REBUILDABLE = /(^|\/)(node_modules|target|dist|build|out|coverage|\.next|\.nuxt|\.turbo|\.parcel-cache|\.gradle|\.venv|venv|__pycache__|\.pytest_cache|\.mypy_cache|\.tox|\.cache|\.nyc_output|\.vitest|\.DS_Store|\.metadata_never_index|[^/]*\.pyc|[^/]*\.tsbuildinfo)$/;
// Entries in the per-user temp folder ($TMPDIR) owned by macOS, system/SSO extensions or language runtimes: never pruned as agent scratch in safe mode.
export const USER_TEMP_SKIP = /^(com\.apple\.|org\.webkit\.|com\.github\.|com\.microsoft\.(?!edgemac\.)|TemporaryItems$|MediaCache$|AudioComponentRegistrar$|node-compile-cache$)|\.ssoextension$/;
// Never reclaimed anywhere, in any mode.
export const PROTECTED_PATH = /(^|\/)(AgentBundles|vault|vm-extra\.img)(\/|$)/i;
// Never reclaimed in safe mode, wherever it is met (worktree copies included).
export const HELD = /(^|\/)(AgentBundles|vault|tandem-wt\.noindex|vm-extra\.img)(\/|$)/i;
// A session whose working folder was one of these was a throwaway headless run.
export const TEMP_CWD = /^(\/private)?\/(tmp|var\/folders)(\/|$)/;
export const CACHES = ['.npm/_cacache', '.cache/gh', 'Library/Caches/ms-playwright', 'Library/Caches/pip', 'Library/Caches/go-build', 'Library/Caches/pnpm'];
const POOL_RESERVED = /^(keeper-|copilot-prewarm-)/;

// Read raw Git objects, never the checkout's copy, filters or install script.
const originRef = (read, name) => read('for-each-ref', '--format=%(refname) %(symref) %(objecttype) %(objectname)', `refs/remotes/origin/${name}`);
function regularBlob(read, commit, name) {
  const entry = read('ls-tree', '--full-name', commit, '--', name);
  if (entry === '') return ''; // Absent, unlike an unreadable or malformed entry.
  const row = entry?.match(/^100644 blob ([0-9a-f]{40,64})\t(.+)\n$/);
  return row && row[2] === name ? row[1] : null;
}

function installRevision(read, tip, checkout) {
  if (checkout === tip) return tip;
  // A merge can make a topic's own declaration reachable. Only a unique fork point on
  // the default branch's first-parent chain can supply a historical declaration.
  if (read('rev-parse', '--is-shallow-repository') !== 'false\n') return null;
  const base = read('merge-base', '--all', tip, checkout)?.match(/^([0-9a-f]{40,64})\n$/)?.[1];
  if (!base) return null;
  if (base === tip) return tip;
  // Exclude the parents of the fork point so a recent checkout needs only a short walk.
  const history = read('rev-list', '--first-parent', tip, '--not', `${base}^@`);
  return history?.endsWith(`\n${base}\n`) ? base : null;
}

const INSTALL_WORKFLOW = '.github/workflows/install-outputs.yml';
const OURO_UI_ORIGIN = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)ourostack\/ouro-ui(?:\.git)?\n$/;
function verifiedInstallList(gh, home, revision, text, bundle) {
  const name = `${revision}.sha256`, proof = `${revision}.sigstore.json`;
  let dir;
  try {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'housesitter-attest-'));
    fs.writeFileSync(path.join(dir, name), text, { flag: 'wx', mode: 0o600 });
    fs.writeFileSync(path.join(dir, proof), bundle, { flag: 'wx', mode: 0o600 });
    const r = sh(gh, ['attestation', 'verify', name, '--bundle', proof, '--repo', 'ourostack/ouro-ui',
      '--signer-workflow', `ourostack/ouro-ui/${INSTALL_WORKFLOW}@refs/heads/main`, '--source-ref', 'refs/heads/main',
      '--deny-self-hosted-runners', '--format', 'json'], {
      cwd: dir, timeout: 30000, killSignal: 'SIGKILL',
      env: { HOME: home, PATH: '/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin', GH_CONFIG_DIR: dir, GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' },
    });
    if (r.error || r.status !== 0) return false;
    // One main run can sign several older installs. gh checks the digest, not the
    // install revision: both must belong to the same subject in its verified result.
    const results = JSON.parse(r.stdout);
    if (!Array.isArray(results) || results.length !== 1) return false;
    const subjects = results[0]?.verificationResult?.statement?.subject;
    if (!Array.isArray(subjects)) return false;
    const named = subjects.filter(s => s?.name === name);
    return named.length === 1 && named[0].digest?.sha256 === createHash('sha256').update(text).digest('hex');
  } catch (e) {
    if (e.code || e instanceof SyntaxError) return false;
    throw e;
  } finally {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
}

function installChecksums(read, checkout, gh, home, fetchOrigin) {
  const head = originRef(read, 'HEAD');
  const match = head?.match(/^refs\/remotes\/origin\/HEAD refs\/remotes\/origin\/(\S+) commit ([0-9a-f]{40,64})\n$/);
  if (!match) return null;
  const [, branch, tip] = match;
  const unchanged = () => originRef(read, 'HEAD') === head;
  const entryAt = commit => regularBlob(read, commit, '.housesitter-generated.sha256');
  const entry = entryAt(tip);
  if (entry !== '') {
    const current = entry && checksumFiles(read('cat-file', 'blob', entry));
    if (!current) return null;
    const revision = installRevision(read, tip, checkout);
    if (!revision) return null;
    const old = revision === tip ? '' : entryAt(revision);
    const files = old === '' ? current : old && checksumFiles(read('cat-file', 'blob', old));
    return files && { files, unchanged };
  }

  // Only Ouro UI publishes separate lists. The branch transports the pair; it
  // cannot authorize a list, even when the branch commit itself is signed.
  if (branch !== 'main' || !regularBlob(read, tip, INSTALL_WORKFLOW)) return null;
  const remote = () => {
    const configured = read('config', '--get-all', 'remote.origin.url');
    if (!configured || configured !== read('remote', 'get-url', '--all', 'origin')) return null;
    return configured === fetchOrigin() ? configured : null;
  };
  const url = remote();
  if (!url) return null;
  const publication = () => originRef(read, 'install-outputs');
  const ref = publication();
  const commit = ref?.match(/^refs\/remotes\/origin\/install-outputs  commit ([0-9a-f]{40})\n$/)?.[1];
  if (!commit) return null;
  const revision = installRevision(read, tip, checkout);
  if (!revision) return null;
  const prefix = `${revision.slice(0, 2)}/${revision}`;
  const list = regularBlob(read, commit, `${prefix}.sha256`);
  const proof = regularBlob(read, commit, `${prefix}.sigstore.json`);
  if (!list || !proof) return null;
  const text = read('cat-file', 'blob', list);
  const files = checksumFiles(text);
  const bundle = read('cat-file', 'blob', proof);
  if (!files || !bundle || bundle.includes('\ufffd') || !verifiedInstallList(gh, home, revision, text, bundle)) return null;
  return { files, unchanged: () => unchanged() && publication() === ref && remote() === url };
}

function checksumFiles(text) {
  if (!text || text.includes('\ufffd')) return null;
  const files = new Map();
  for (const line of text.replace(/\n$/, '').split('\n')) {
    const row = /^([0-9a-f]{64})  ([^\\\x00-\x1f]+)$/.exec(line);
    if (!row) return null;
    const [, sum, name] = row;
    if (files.has(name) || PROTECTED_PATH.test(name) || name.split('/').some((s) => !s || s === '.' || s === '..' || s.toLowerCase() === '.git')) return null;
    files.set(name, sum);
    for (let dir = path.dirname(name); dir !== '.'; dir = path.dirname(dir)) {
      if (files.get(dir)) return null;
      files.set(dir, null);
    }
  }
  return files;
}

// Git collapses a whole ignored directory into one entry. Check every child, so one extra
// file keeps the worktree even alongside exact copies of the generated files.
function matchesInstallOutputs(root, names, files, unchanged) {
  try {
    const base = fs.realpathSync.native(root), observed = new Map();
    for (const name of names) {
      const expected = files.get(name);
      if (expected === undefined) return false;
      const file = path.join(base, name);
      const st = fs.lstatSync(file);
      if (st.isSymbolicLink() || fs.realpathSync.native(file) !== file) return false;
      observed.set(file, st);
      if (expected === null) {
        if (!st.isDirectory()) return false;
        const entries = fs.readdirSync(file);
        if (!entries.length) return false;
        for (const child of entries) names.push(`${name}/${child}`);
        continue;
      }
      if (!st.isFile() || st.size > 64 * 1024 * 1024) return false;
      const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      try {
        const bytes = Buffer.allocUnsafe(st.size);
        if (fs.readSync(fd, bytes) !== st.size || createHash('sha256').update(bytes).digest('hex') !== expected) return false;
      } finally { fs.closeSync(fd); }
    }
    // Git can see new top-level paths, but not a new child of a collapsed folder or a change
    // to an ignored file read early in the pass. Check those files and directories last.
    if (!unchanged()) return false;
    for (const [file, before] of observed) {
      const after = fs.lstatSync(file);
      if (before.dev !== after.dev || before.ino !== after.ino || before.ctimeMs !== after.ctimeMs || before.size !== after.size) return false;
    }
    return true;
  } catch (e) {
    if (e.code) return false; // An unreadable or disappearing entry keeps the worktree.
    throw e;
  }
}

// Why a worktree may not be removed now, or null when it may. `w`: { dir, linked, usedByApp, open, changedAt, protectedBy }.
export function whyKeep(w, now, t = DP) {
  if (!w.linked) return 'it is a main checkout, not a linked worktree';
  if (w.protectedBy) return `launchd or Housesitter runs from it (${w.protectedBy})`;
  if (w.usedByApp) return 'an unarchived app session uses it';
  if (w.open) return 'a running process has it open';
  if (!(now - w.changedAt >= t.quiet)) return 'something in it changed in the last 24 hours';
  return null;
}

// Why a linked worktree of a repository may not be removed as landed, or null when it may. `w`: { dir, inPool, protectedBy, usedByApp,
// open, quiet, dirty, landed }; the last three are asked in this order only while the earlier ones pass, since each costs more.
// By default `isOffLimits` skips tandem-wt.noindex and ~/.copilot/copilot-worktrees unless opted in via `includePools: true`, and
// always holds AgentBundles, vaults, vm-extra.img, housesitter releases, keeper-* / copilot-prewarm-*, and the pool roots themselves.
export const isOffLimits = (dir, copilotWorktrees, { includePools = false } = {}) => {
  if (PROTECTED_PATH.test(dir) || dir.includes('/housesitter/releases/')) return true;
  const base = path.basename(dir);
  if (POOL_RESERVED.test(base)) return true;
  if ((copilotWorktrees && dir === copilotWorktrees) || base === 'tandem-wt.noindex') return true;
  if (!includePools && (dir.split('/').includes('tandem-wt.noindex') || (copilotWorktrees && dir.startsWith(`${copilotWorktrees}/`)))) return true;
  return false;
};
export function landedWorktreeKeep(w, quietLabel = '24 hours') {
  if (w.inPool === null) return "the app's worktree pool could not be read";
  if (w.inPool) return "it is in the app's reusable worktree pool";
  if (w.protectedBy) return 'launchd or Housesitter runs from it';
  if (w.usedByApp()) return 'an unarchived app session uses it';
  if (w.open()) return 'a running process has it open';
  if (!w.quiet()) return `something in it changed in the last ${quietLabel}`;
  const dirty = w.dirty();
  if (w.hung?.()) return 'git did not answer';
  if (dirty) return 'it has uncommitted or untracked changes';
  const landed = w.landed();
  if (w.hung?.()) return 'git did not answer';
  if (!landed) return 'its work has not landed on the default branch';
  return null;
}

// Why a cache may not be removed now, or null when it may. `c`: { open, removedAt } (removedAt: when a pass last removed
// it, from disk-prune.json). The worktree rule "nothing changed for 24 hours" does not fit a cache: Playwright's
// browsers are only read while tests run, and APFS does not keep access times, so a cache in use looks quiet. What does
// show use is a removal undone: a pass removed it, and something put it back within a week. Then removing it again
// frees nothing for long and costs every lane a download, so it stays. Past the week it may go once more, so a cache
// nobody needs any more is not kept for ever; the worst case is one download a week, not one every ten minutes.
export function whyKeepCache(c, now, t = DP) {
  if (c.open) return 'a running process has a file open in it';
  if (c.costly && !c.urgent) return 'it costs every lane a download to rebuild, and free space is not urgent';
  if (c.removedAt != null && now - c.removedAt < t.cacheBack) return `it came back within ${Math.round(t.cacheBack / 86400000)} days of being removed, so something uses it`;
  return null;
}

// Why the heavy parts of a session folder may not go now, or null when they may. `s`: { live, open, quietFor }.
export function whyKeepSession(s, t = DP) {
  if (s.live) return 'the app lists it';
  if (s.open) return 'a running process has a file open in it';
  if (!(s.quietFor >= t.deadQuiet)) return 'something in it changed in the last 2 days';
  return null;
}

const top = (b) => (b?.top || []).slice(0, 3).map((x) => `${x.name} ${gib(x.size)}${x.grew > 0 ? ` (+${gib(x.grew)} since ${b.since || 'an earlier breakdown, time unknown'})` : ''}`).join('; ');

// One pass. deps are real (realDiskDeps) or fakes.
// The deadline is checked between items, so a call that never returns (an app or git call that hangs) holds the pass, and
// launchd starts no other while it runs. After `ms` this records a `hung` row naming the phase it was in, then ends the process.
export function hangGuard({ ms = DP.hangAfter, progress = {}, passLog, exit, setTimer = setTimeout, clearTimer = clearTimeout, now = Date.now }) {
  const started = now();
  progress.hangAt = started + ms;
  const h = setTimer(() => {
    try { passLog?.({ at: new Date(started).toISOString(), action: 'hung', ms: now() - started, phase: progress.phase ?? 'start', phases: progress.phases ?? {} }); } catch { /* a courtesy */ }
    exit(3);
  }, ms);
  h?.unref?.();
  return () => clearTimer(h);
}

// What stopped a dry run's stages early, one line each; none when it finished.
export const previewErrors = (r) => [
  r.sharedFiles && previewStopped(r.sharedFiles) && `identical files: ${previewStopped(r.sharedFiles)}`,
  r.sessionLogs?.error && `session logs: ${r.sessionLogs.error}`,
].filter(Boolean);

export async function pass(opts, deps, say = () => {}) {
  const t = { ...DP, ...(opts.t || {}) };
  const now = deps.now();
  const out = (m) => say(`${iso(now)} disk-prune: ${m}`);
  const st0 = deps.readState() || {};
  const before = deps.usage();
  const floor = floorOf(t, before.size), margin = marginOf(t, before.size);
  const stamp = (patch) => { if (!opts.dry_run) deps.writeState({ ...(deps.readState() || {}), ...patch }); };
  const started = Date.now();
  const phases = {};
  let last = Date.now();
  if (opts.progress) opts.progress.phases = phases;
  const timed = async (name, fn) => { if (opts.progress) opts.progress.phase = name; const t0 = Date.now(); try { return await fn(); } finally { phases[name] = (phases[name] || 0) + (Date.now() - t0); last = Date.now(); } };
  const lap = (name) => { const n = Date.now(); phases[name] = (phases[name] || 0) + (n - last); last = n; };
  let rows;
  const getRows = async () => (rows === undefined ? (rows = (await deps.sessionRows?.()) || null) : rows);
  // Where the bytes are: daily, and at once (at most every `triggerEvery`) when free space fell by more than `dropBytes` since the
  // highest free space seen since the last breakdown (a slow decline counts, a recovery then a fall counts), so a drop names its owner. A cheap pass stays cheap: only the fall pays for the walk.
  // A fall while the Data volume's used space grew by no more than `dropBytes` since that breakdown is swap, not files: it's skipped and the row says so.
  let bdInfo = null, bdRan = false, deadlineAt = null, hyg = null;
  const runBreakdown = (why, extra = {}) => timed(why === 'daily' ? 'breakdown' : 'breakdown (free space fell)', async () => {
    const b = deps.breakdown?.(st0.breakdown, t.breakdownBudget); if (!b) return;
    const since = st0.breakdown?.at ? iso(st0.breakdown.at) : null;
    stamp({ breakdown: { ...b, at: now, since, free: before.free, ...(typeof dataUsed === 'number' ? { dataUsed } : {}) }, peakFree: { at: now, free: before.free } }); bdRan = true;
    bdInfo = { why, since, ...extra, ...(fallBase ? { fallSince: { at: iso(fallBase.at), free: fallBase.free } } : {}), ...(b.stalled?.length ? { stalled: b.stalled } : {}), ...(b.unmeasured?.length ? { unmeasured: b.unmeasured } : {}), ...(b.measurementReasons?.length ? { measurementReasons: b.measurementReasons } : {}), grew: (b.top || []).filter((x) => Math.abs(x.grew || 0) > t.growRow).map((x) => ({ name: x.name, size: x.size, grew: x.grew })) };
  });
  // The fall is measured from the highest free space seen since the last breakdown (the breakdown's own free space to begin with), so a
  // fall after a recovery counts; a state from before that was recorded falls back to the previous pass.
  const lastBd = typeof st0.breakdown?.free === 'number' ? { at: st0.breakdown.at, free: st0.breakdown.free } : null;
  const sawPeak = lastBd && typeof st0.peakFree?.free === 'number' && st0.peakFree.at >= lastBd.at ? st0.peakFree : null;
  let fallBase = lastBd && sawPeak && sawPeak.free > lastBd.free ? { at: sawPeak.at, free: sawPeak.free } : lastBd;
  if (fallBase && before.free > fallBase.free) { fallBase = { at: now, free: before.free }; if (!opts.dry_run) stamp({ peakFree: fallBase }); }
  else if (lastBd && !sawPeak && !opts.dry_run) stamp({ peakFree: fallBase });
  const dropped = fallBase ? fallBase.free - before.free : typeof st0.lastFree === 'number' ? st0.lastFree - before.free : 0;
  let dataUsed = null;
  try { dataUsed = deps.dataUsed?.() ?? null; } catch { /* a courtesy */ }
  // A fall with no growth on the Data volume is swap (or another volume): no file to name, so it doesn't pay for the walk.
  const dataGrew = typeof dataUsed === 'number' && typeof st0.breakdown?.dataUsed === 'number' ? dataUsed - st0.breakdown.dataUsed : null;
  const fellOnly = dataGrew != null && dataGrew <= t.dropBytes;
  const needBreakdown = !opts.dry_run && dropped > t.dropBytes && !fellOnly && !(now - (st0.breakdown?.at || 0) < t.triggerEvery);
  let gitPackVolume;
  const pending = st0.pendingGitPackVolume;
  if (!opts.dry_run && pending && now - pending.at >= 5 * 60000) {
    // This later observation includes other writers. It never changes reclaimedBytes.
    gitPackVolume = { repackedAt: iso(pending.at), at: iso(now) };
    try {
      const free = deps.freeOnDevice(pending.device);
      if (Number.isFinite(free)) gitPackVolume.free = free;
      else gitPackVolume.unavailable = 'volume no longer mounted under the repository roots';
    } catch (e) { gitPackVolume.unavailable = e.message; }
    out(gitPackVolume.unavailable ? `Git volume sample unavailable: ${gitPackVolume.unavailable}` : `Git volume now has ${gib(gitPackVolume.free)} free (all disk activity)`);
  }
  if (!opts.dry_run) stamp({ lastFree: before.free, ...(gitPackVolume ? { pendingGitPackVolume: null } : {}) });
  const retentionDue = Boolean(opts.force || opts.dry_run) || !(now - (st0.retentionAt || 0) < t.retainEvery);
  let packs, shared, smaller;
  const finishRetention = async () => {
    if (needBreakdown && !bdRan) await runBreakdown('free space fell', { drop: dropped });
    // A large repack can outlast the ordinary pass. Never extend any other stage.
    const until = Math.min(started + t.hangAfter, opts.progress?.hangAt ?? Infinity) - 5 * 60000;
    const startBy = Math.min(started + t.passDeadline, until - 5 * 60000);
    if (retentionDue && deps.shareFiles && !late() && Date.now() < startBy) {
      shared = await timed('shared files', () => deps.shareFiles({
        on: t.shareWorktreeFiles && !t.safeMode, dry: Boolean(opts.dry_run), until: startBy, previous: st0.sharedWorktrees, advance: (sharedWorktrees) => stamp({ sharedWorktrees }),
      }));
      if (shared) out(shared.message);
    } else if (opts.dry_run && deps.shareFiles && t.shareWorktreeFiles && !t.safeMode) {
      shared = { error: 'time ran out before it looked for any', message: 'the preview never got to identical files: time ran out' };
      out(shared.message);
    }
    if (retentionDue && deps.compressSessions && !late() && Date.now() < startBy) {
      smaller = await timed('session logs', () => deps.compressSessions({ on: t.compressIdleSessions && !t.safeMode, dry: Boolean(opts.dry_run), until: startBy }));
      if (smaller) out(smaller.message);
    }
    if (retentionDue && !t.safeMode && deps.gitPacks && !late() && Date.now() < startBy) {
      if (pending && !gitPackVolume && !opts.dry_run) {
        packs = { status: 'deferred', bytes: 0, message: 'deferred Git packs until the previous volume sample is due' };
        out(packs.message);
        return;
      }
      packs = await timed('Git packs', () => deps.gitPacks({
        dry: Boolean(opts.dry_run), floor, startBy, until, previous: st0.gitPackCursor, advance: (gitPackCursor) => stamp({ gitPackCursor }),
      }));
      if (packs) {
        out(packs.message);
        if (!opts.dry_run && packs.status === 'repacked') stamp({ pendingGitPackVolume: { at: deps.now(), device: packs.device } });
        if (packs.bytes > 0 && !opts.dry_run && packs.status === 'repacked') {
          retained.gitPacks = packs.bytes;
          retainedTotal += packs.bytes;
          stamp({ retention: { at: iso(now), reclaimedBytes: retainedTotal, ...retained } });
        }
      }
    }
  };
  const record = async (res) => {
    const ms = Date.now() - started;
    // What the pass removed and why it kept the rest, so the log alone answers "what went, and what stayed".
    const gt = deps.gitTimeouts?.() || [];
    const row = { at: iso(now), action: res.action, retention: retentionDue, free: before.free, ...(dataUsed == null ? {} : { dataUsed }), after: res.after ?? (res.reclaimed?.landedBytes || res.reclaimed?.laneBytes || res.reclaimed?.browserClones || res.reclaimed?.retention?.sharedBuilds ? deps.usage().free : before.free), ms, phases,
      reclaimedBytes: res.reclaimedBytes ?? 0, ...(bdInfo ? { breakdown: bdInfo } : {}), ...(!opts.dry_run && dropped > t.dropBytes && fellOnly ? { breakdownSkipped: { drop: dropped, dataGrew } } : {}), landed: (res.reclaimed?.landed || []).map((x) => ({ dir: x.dir, bytes: x.bytes })), laneBuild: (res.reclaimed?.laneBuild || []).map((x) => ({ dir: x.dir, bytes: x.bytes })), laneBytes: res.reclaimed?.laneBytes ?? 0, keeps: res.keeps || {}, ...(spotlight.length ? { spotlightJournals: spotlight } : {}),
      ...(hyg ? { hygiene: { sessions: hyg.sessions, flagged: hyg.flagged, promised: hyg.promised, worktrees: hyg.worktrees, branches: hyg.branches.length, branchesByRepo: hyg.branches.reduce((a, b) => ({ ...a, [b.repo]: (a[b.repo] || 0) + 1 }), {}), bytes: hyg.bytes, waiting: hyg.waiting, keeps: hyg.keeps } } : {}),
      ...(shared ? { sharedFiles: shared } : {}),
      ...(smaller ? { sessionLogs: smaller } : {}),
      ...(packs ? { gitPacks: packs, after: res.after ?? deps.usage().free } : {}),
      ...(gitPackVolume ? { gitPackVolume } : {}),
      ...(gt.length ? { gitTimeouts: gt } : {}), ...(deadlineAt ? { deadline: { seconds: Math.round(t.passDeadline / 1000), after: deadlineAt } } : {}) };
    if (!opts.dry_run) { try { deps.passLog?.(row); } catch { /* a courtesy */ } }
    out(`pass took ${(ms / 1000).toFixed(1)} s (${res.action}${retentionDue ? ', with retention' : ', free-space check only'}${Object.keys(phases).length ? `: ${Object.entries(phases).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${(v / 1000).toFixed(1)} s`).join(', ')}` : ''})`);
    if (gt.length) out(`git did not answer within its timeout: ${gt.map((x) => `${x.cmd} (${x.seconds} s)`).join('; ')}`);
    if (deadlineAt) out(`pass deadline of ${Math.round(t.passDeadline / 60000)} min reached after ${deadlineAt}; what it finished is recorded, the rest waits for the next pass`);
    return { ...res, ms, phases, ...(row.hygiene ? { hygiene: row.hygiene } : {}), ...(shared ? { sharedFiles: shared } : {}), ...(smaller ? { sessionLogs: smaller } : {}), ...(packs ? { gitPacks: packs } : {}), ...(gitPackVolume ? { gitPackVolume } : {}) };
  };

  if (!opts.dry_run) {
    if (!(now - (st0.ledgerAt || 0) < t.ledgerEvery)) { deps.ledger?.({ at: iso(now), free: before.free, pct: before.pct }); stamp({ ledgerAt: now }); }
  }
  const keeps = {};
  const keep = (cat, why) => { const c = (keeps[cat] ||= {}); c[why] = (c[why] || 0) + 1; };
  const reclaimed = { landed: [], landedBytes: 0, caches: 0, thin: 0, thinned: [], worktrees: [], clones: [], cloned: 0, scratch: 0, browserClones: 0, junk: [], junked: 0, laneBuild: [], laneBytes: 0, buildOutput: [], idle: [], idled: 0, sessions: 0, histories: 0, rescued: [] };
  // Retention for agent storage, at most hourly: it walks session folders. Only files/ of an archived session nobody has touched
  // for 72 hours: events.jsonl(.gz), session.db, images/ and checkpoints stay, so the app can still restore the session.
  // In safe mode a consumer is looked for again, with a fresh lsof, right before each mutation; an lsof that fails counts as open.
  const isOpen = (p) => (t.safeMode ? (deps.openFresh ? deps.openFresh(p) : true) : deps.open(p));
  // Why files/ of a session may not go, or null. What the app says comes first, since it costs nothing.
  const sessionWhy = (rows, id, archived) => {
    if (!rows?.known || !rows.filesArchived || !rows.running || !rows.auto) return 'session state could not be read';
    if ((archived || rows.known.has(id)) && !rows.filesArchived.has(id)) return 'the app still lists it';
    if (rows.running.has(id)) return 'the session is running';
    if (rows.auto.has(id)) return 'the session has an automation';
    return null;
  };
  // Asked again right before each removal, with the app's rows and the open files read afresh. What can't be read keeps the folder.
  const scratchWhy = async (s, quiet, archived) => {
    try {
      const held = deps.scratchHeld?.(s);
      if (held !== null) return held || 'checkout and lock state could not be read';
      const ms = Math.max(DP.archivedQuiet, quiet);
      if (!(deps.quietFor(s.dir, ms) >= ms)) return 'changed within 72 h or quiet time is unknown';
      if (!deps.openFresh || deps.openFresh(s.dir) !== false || deps.openFresh(s.files) !== false) return 'a process has it open or open files are unknown';
      return sessionWhy(await deps.sessionRows?.(), s.id, archived); // the quickest to read, so nothing slow comes after it
    } catch (e) { return `scratch safeguards could not be read: ${e.message}`; }
  };
  const retained = { archivedFiles: 0, ghCache: 0, agencyLogs: 0, buildOutput: 0, spotlight: 0 };
  const spotlight = [];
  let retainedTotal = 0;
  const retain = async () => {
    if (!opts.dry_run && !t.safeMode) await timed('lean hooks', async () => { try { deps.ensureLeanHooks?.(); } catch { /* a courtesy; the pass goes on */ } });
    const rows = await timed('session rows', getRows);
    const dropScratch = async (s, { quiet, archived, cat, what }) => {
      const first = sessionWhy(rows, s.id, archived) || deps.scratchHeld?.(s);
      if (first) { keep(cat, first); return; }
      const n = deps.size(s.files); // before the checks: sizing a big folder takes a while, and they must be the last thing read
      const why = await scratchWhy(s, quiet, archived);
      if (why) { keep(cat, why); return; }
      // No look at the clock here: a folder that has passed every check goes, or one whose checks are slow never would.
      if (!opts.dry_run) { try { deps.remove(s.files); } catch (e) { out(`could not remove files/ of ${what} session ${s.id.slice(0, 8)}: ${e.message}`); return; } }
      retained.archivedFiles += n; out(`${opts.dry_run ? 'would remove' : 'removed'} files/ of ${what} session ${s.id.slice(0, 8)}: ${gib(n)}`);
    };
    // Goes through these ids for at most `scratchFilesBudget`. The next pass starts where this one stopped, so folders that
    // have to stay can't keep the ones after them from ever being looked at.
    const scratchTurn = async (stage, ids, take) => {
      const stageEnd = Date.now() + t.scratchFilesBudget, stop = () => late() || Date.now() > stageEnd;
      const from = st0.scratchFrom?.[stage], order = [...ids].sort();
      const at = Math.max(0, order.findIndex((id) => id >= from));
      const todo = [...order.slice(at), ...order.slice(0, at)];
      let next = 0;
      while (next < todo.length && !stop()) await take(todo[next++]);
      stamp({ scratchFrom: { ...(deps.readState()?.scratchFrom || {}), [stage]: todo[next] } });
      if (next < todo.length) out(`${stage} stage ended early; ${todo.length - next} session(s) wait for the next pass`);
    };
    await timed('archived files/', async () => {
      if (t.safeMode) return;
      await scratchTurn('archived files/', rows?.filesArchived || [], async (id) => {
        const s = deps.archivedScratch?.(id);
        if (s) await dropScratch({ ...s, id }, { quiet: t.archivedQuiet, archived: true, cat: 'archived scratch', what: 'archived' });
      });
    });
    await timed('idle session files/', async () => {
      // Out of safe mode the stage above has had the archived ones. In safe mode it is off, and this one takes them.
      const found = (rows ? deps.idleSessionScratch?.(now - t.idleScratchQuiet) || [] : []).filter((s) => t.safeMode || !rows.filesArchived?.has(s.id));
      const byId = new Map(found.map((s) => [s.id, s]));
      await scratchTurn('idle session files/', byId.keys(), async (id) => {
        const archived = Boolean(rows.filesArchived?.has(id));
        await dropScratch(byId.get(id), { quiet: t.idleScratchQuiet, archived, cat: 'idle session scratch', what: archived ? 'archived' : 'idle' });
      });
    });
    await timed('old sessions', async () => {
      if (!rows?.running || !rows.auto || !rows.live || !rows.known) return; // unknown means not safe
      const stageEnd = Date.now() + t.oldSessionBudget;
      // One lsof of the whole machine, at most `openSnapshotAge` old at each removal, instead of one lsof per folder.
      let snap = null, snapAt = 0;
      const openNow = (s) => {
        if (!snap || Date.now() - snapAt > t.openSnapshotAge) { snap = deps.openSnapshot?.() || isOpen; snapAt = Date.now(); }
        return snap(s.dir);
      };
      const minQuiet = Math.min(t.oldSessionQuiet, t.scratchSessionQuiet, t.unlistedSessionQuiet);
      let gone = 0, bytes = 0, waiting = 0;
      for (const s of deps.oldSessions?.(now - minQuiet) || []) {
        if (late()) break;
        if (rows.live.has(s.id) || rows.orphans?.has(s.id) || rows.running.has(s.id) || rows.auto.has(s.id)) { keep('old session', 'the app still lists it'); continue; }
        if (s.held || PROTECTED_PATH.test(s.dir) || (deps.protectedDirect || deps.protectedBy)?.(s.dir)) { keep('old session', 'it is protected'); continue; }
        const known = rows.known.has(s.id);
        const need = known ? t.oldSessionQuiet : (TEMP_CWD.test(s.cwd || '') ? Math.min(t.unlistedSessionQuiet, t.scratchSessionQuiet) : t.unlistedSessionQuiet);
        if (now - (s.changedAt ?? 0) < need) { keep('old session', known ? 'changed within 14 days' : `changed within ${Math.round(need / 3600000)} h`); continue; }
        if (Date.now() > stageEnd) { waiting++; continue; }
        if (openNow(s)) { keep('old session', 'a process has it open'); continue; }
        const n = deps.size(s.dir);
        if (!opts.dry_run) { try { deps.remove(s.dir); } catch (e) { out(`could not remove old session ${s.id.slice(0, 8)}: ${e.message}`); continue; } }
        retained.archivedFiles += n; gone++; bytes += n;
      }
      if (gone) out(`${opts.dry_run ? 'would remove' : 'removed'} ${gone} old session folder(s): ${gib(bytes)}`);
      if (waiting) out(`old-session stage ended after ${Math.round(t.oldSessionBudget / 60000)} min; ${waiting} folder(s) wait for the next pass`);
    });
    await timed('gh cache', async () => {
      // Off in safe mode: thousands of tiny entries cannot each get a fresh open check.
      for (const e of t.safeMode ? [] : deps.ghCacheOld?.(now - t.ghCacheMaxAge) || []) {
        if (!opts.dry_run) { try { deps.remove(e.path); } catch (er) { out(`could not remove gh cache entry ${e.path}: ${er.message}`); continue; } }
        retained.ghCache += e.size;
      }
    });
    if (retained.ghCache) out(`${opts.dry_run ? 'would remove' : 'removed'} gh cache entries older than 24 h: ${gib(retained.ghCache)}`);
    // Closed Agency logs: gzipped in place (CRC-checked, mode and mtime kept), never deleted. Only *.log one level down, quiet for a day and not open.
    await timed('agency logs', async () => {
      const stageEnd = Date.now() + t.agencyLogBudget, stop = () => late() || Date.now() > stageEnd;
      if (!opts.dry_run) deps.tidyLogs?.(Date.now() - t.agencyLogLeftover);
      const logs = (deps.agencyLogs?.(now - t.agencyLogQuiet) || []).sort((a, b) => b.size - a.size);
      let files = 0, next = 0, waiting = 0, unanswered = false;
      while (next < logs.length && !unanswered && !stop()) {
        const batch = logs.slice(next, next += t.agencyLogBatch);
        const done = deps.gzipLogs(batch.map((f) => f.path), { dry: Boolean(opts.dry_run), stop });
        for (const f of batch) {
          const r = done.get(f.path);
          if (r.waiting) { waiting++; unanswered ||= r.unanswered; continue; }
          if (r.error) { if (!opts.dry_run) out(`could not compress log ${f.path}: ${r.error}`); continue; }
          retained.agencyLogs += r.saved ?? f.size; files++;
        }
      }
      waiting += logs.length - next;
      if (files) out(`${opts.dry_run ? 'would compress' : 'compressed'} ${files} closed Agency log(s): ${gib(retained.agencyLogs)}`);
      if (waiting) out(`Agency log stage ${unanswered ? 'ended because lsof did not say which logs are open' : 'ran out of time'}; ${waiting} log(s) wait for the next pass`);
    });
    const storage = retained.archivedFiles + retained.ghCache + retained.agencyLogs;
    retainedTotal += storage;
    if (storage) out(`${opts.dry_run ? 'would reclaim' : 'reclaimed'} ${gib(storage)} of agent storage (archived files/ ${gib(retained.archivedFiles)}, gh cache ${gib(retained.ghCache)}, Agency logs ${gib(retained.agencyLogs)})`);

    await timed('compress histories', async () => {
      for (const id of rows?.archived || []) {
        if (late()) break;
        if (rows.live.has(id)) continue;
        // Most archived ids have no history left to compress; asking Shepherd costs a sqlite3 process each.
        if (deps.historyToCompress && !deps.historyToCompress(id)) continue;
        const r = await deps.compress(id, { dryRun: Boolean(opts.dry_run) });
        if (!r.ok) continue;
        const saved = opts.dry_run ? r.before : r.before - r.after;
        reclaimed.histories += saved; out(`${opts.dry_run ? 'would compress' : 'compressed'} the history of archived session ${id.slice(0, 8)}: ${gib(saved)}`);
      }
    });

    // Before browser clones: this stage is cheap, and browser clones can use up the whole pass deadline under load.
    await timed('spotlight journals', async () => {
      const all = deps.spotlightJournals?.() || [];
      // Without Full Disk Access (TCC), a launchd job cannot read ~/Library/Metadata and the list comes back empty: say so in the row.
      if (all.denied) { keep('spotlight journals', `cannot read PipelineStorage (${all.denied}); node needs Full Disk Access`); out(`cannot read the Spotlight journals (${all.denied}): give node Full Disk Access`); }
      const old = all.filter((j) => {
        if (now - j.mtime < t.spotlightJournalAge) { keep('spotlight journals', 'written within 3 days'); return false; }
        return true;
      });
      if (!old.length) return;
      // One list of open files for the stage: a journal is a single file, and one lsof per file would take minutes.
      const openNow = deps.openSnapshot ? deps.openSnapshot() : isOpen;
      const freed = new Set();
      for (const j of old) {
        if (late()) break;
        if (openNow(j.path)) { keep('spotlight journals', 'a process has it open'); continue; }
        if (!opts.dry_run) { try { deps.remove(j.path); } catch (e) { out(`could not remove Spotlight journal ${j.path}: ${e.message}`); continue; } }
        spotlight.push({ path: j.path, bytes: j.size });
        // Hard links: the bytes come back once, when the last name of the file goes.
        if (!freed.has(j.ino ?? j.path)) { freed.add(j.ino ?? j.path); retained.spotlight += j.size; }
      }
      if (spotlight.length) out(`${opts.dry_run ? 'would remove' : 'removed'} ${spotlight.length} Spotlight journal file(s) older than 3 days: ${gib(retained.spotlight)}`);
      retainedTotal += retained.spotlight;
    });

    // Idle build output (`sweepBuildOutput`): safe mode included, since every entry is regenerable and gated on open files,
    // running builds, protected paths and quiet time.
    await timed('idle build output', async () => {
      const r = sweepBuildOutput({ t, deps, dry: opts.dry_run, out, keep, isOpen, late });
      reclaimed.buildOutput.push(...r.removed); retained.buildOutput += r.bytes; retainedTotal += r.bytes;
    });

    // Where the bytes are, daily; last, so the slowest measurement never delays a reclaim.
    if (!opts.dry_run && !bdRan && !(now - (st0.breakdown?.at || 0) < t.breakdownEvery)) await runBreakdown('daily');
    stamp({ retentionAt: now, ...(retainedTotal ? { retention: { at: iso(now), reclaimedBytes: retainedTotal, ...retained } } : {}) });
  };

  // After every other stage that removes something: these copies share almost all their blocks, so they return the least.
  const browserCopies = () => timed('browser clones', async () => {
    const leaked = [];
    let cloneOpen = null, cloneOpenAt = 0;
    for (const dir of deps.leakedClones?.() || []) {
      if (late()) break;
      if (now - (deps.mtimeOf?.(dir) ?? deps.changedAt(dir)) < t.leakedCloneQuiet) { keep('browser clones', 'changed within 1 h'); continue; }
      let open;
      if (deps.cloneOpenSnapshot) {
        if (!cloneOpen || Date.now() - cloneOpenAt > t.openSnapshotFresh) { cloneOpen = deps.cloneOpenSnapshot(); cloneOpenAt = Date.now(); }
        open = cloneOpen(dir);
      } else {
        open = isOpen(dir);
      }
      if (open) { keep('browser clones', 'a browser has it open'); continue; }
      let x;
      try { x = removeBrowserCopy(deps, dir, opts.dry_run, out); } catch (e) { out(`could not remove browser clone ${dir}: ${e.message}; try housesitter build-sweep --dry-run`); continue; }
      leaked.push(dir); reclaimed.browserClones += x.bytes;
    }
    if (leaked.length) out(`${opts.dry_run ? 'would remove' : 'removed'} ${leaked.length} leaked browser code-sign clone(s): ${opts.dry_run ? 'reclaimable space unknown (APFS blocks may be shared)' : `${gib(reclaimed.browserClones)} observed disk gain (other disk activity can affect this)`}`);
  });

  const expired = () => Date.now() - started > t.passDeadline;
  // Every stage loop asks this to stop; past the deadline the pass records what it finished and ends.
  const late = () => { if (!expired()) return false; deadlineAt ??= Object.keys(phases).pop() ?? 'start'; return true; };
  const done = () => late() || deps.usage().free >= floor + margin;
  // Linked worktrees agents made with `git worktree add` whose work is already on origin's default branch (a squash merge
  // included). Cheap rules first; a kept one is only counted, since a Mac holds hundreds. Near the floor the idle gate is shorter.
  const reclaimLanded = (quietMs, quietLabel) => {
    // Off in safe mode: landedWhy() fetches into the shared git metadata of a primary checkout and cannot prove every local commit is on a remote.
    if (t.safeMode) return;
    const used = deps.appWorktrees();
    if (used?.known === false) { keep('landed worktrees', "the app's sessions could not be read"); return; }
    reclaimed.landed = []; reclaimed.landedBytes = 0;
    // Where the loop's time goes, by step, so a slow pass says which check was slow (these add to the phase that holds the loop).
    const steps = {};
    const step = (name, fn) => { const t0 = Date.now(); try { return fn(); } finally { steps[name] = (steps[name] || 0) + (Date.now() - t0); } };
    for (const w of deps.landedWorktrees?.({ pruneWorktreePools: Boolean(t.pruneWorktreePools) }) || []) {
      if (done()) break;
      if (PROTECTED_PATH.test(w.dir)) { keep('landed worktrees', 'it is under AgentBundles, a vault or a held path'); continue; }
      let landedBy = null;
      const why = landedWorktreeKeep({
        inPool: deps.inReusablePool?.(w.dir),
        protectedBy: (deps.protectedDirect || deps.protectedBy)?.(w.dir), usedByApp: () => used.has(w.dir), open: () => step('open', () => deps.open(w.dir)),
        quiet: () => step('quiet', () => (deps.quietSince ? deps.quietSince(w.dir, quietMs) : now - deps.changedAt(w.dir) >= quietMs)),
        dirty: () => step('dirty', () => deps.dirty(w.dir)), hung: () => Boolean(deps.gitHung?.(w.dir)), landed: () => step('landed', () => { landedBy = deps.landedWhy(w.dir); return Boolean(landedBy); }),
      }, quietLabel);
      if (why) { keep('landed worktrees', why); continue; }
      const n = step('size', () => deps.size(w.dir));
      if (!opts.dry_run) deps.removalLog?.({ dir: w.dir, kind: 'landed worktree', bytes: n, why: landedBy, at: iso(now) });
      if (!opts.dry_run && !step('remove', () => deps.removeLanded(w.dir))) { out(`could not remove landed worktree ${w.dir}`); continue; }
      reclaimed.landed.push({ dir: w.dir, bytes: n, why: landedBy }); reclaimed.landedBytes += n;
      out(`${opts.dry_run ? 'would remove' : 'removed'} landed worktree ${w.dir}: ${gib(n)} (${landedBy})`);
    }
    for (const [k, v] of Object.entries(steps)) phases[`landed ${k}`] = v;
    if (reclaimed.landed.length) out(`${opts.dry_run ? 'would reclaim' : 'reclaimed'} ${gib(reclaimed.landedBytes)} from ${reclaimed.landed.length} landed worktree(s)`);
  };

  // Rust build output in the lane pool's checkouts: a stopped run's `target` is rebuilt by its next build, and a live run (its
  // copilot.pid names a live process) or one a process has open is never touched. Only the `target` folder goes.
  const reclaimLane = () => {
    // Off in safe mode: nothing here proves an engine/target folder is ignored, regenerable output.
    if (t.safeMode) return;
    const openRun = new Map();
    for (const x of deps.laneBuildOutputs?.() || []) {
      if (done()) break;
      if (x.alive) { keep('lane build output', 'its run is live (copilot.pid)'); continue; }
      if (!openRun.has(x.runDir)) openRun.set(x.runDir, deps.open(x.runDir));
      if (openRun.get(x.runDir)) { keep('lane build output', 'a process has the run open'); continue; }
      if (LANE_SCRATCH.test(path.basename(x.dir)) && !deps.ignored?.(x.dir)) { keep('lane build output', 'git does not ignore it'); continue; }
      const n = deps.size(x.dir);
      if (!opts.dry_run) { try { deps.remove(x.dir); } catch (e) { out(`could not remove lane build output ${x.dir}: ${e.message}`); continue; } }
      reclaimed.laneBuild.push({ dir: x.dir, bytes: n }); reclaimed.laneBytes += n;
      out(`${opts.dry_run ? 'would remove' : 'removed'} lane build output ${x.dir}: ${gib(n)}`);
    }
    if (reclaimed.laneBuild.length) out(`${opts.dry_run ? 'would reclaim' : 'reclaimed'} ${gib(reclaimed.laneBytes)} from ${reclaimed.laneBuild.length} lane build output folder(s)`);
  };

  // A stopped lane's whole checkout: its run is over (no live copilot.pid), nothing has it open, nothing changed for a day, git shows
  // nothing uncommitted, untracked or unsaved-ignored in it, and HEAD is already on a remote branch. Removed with `git worktree remove`
  // (no --force), so the work stays on origin and a re-run of the lane checks it out again. Allowed in safe mode: every gate is verified fresh.
  const reclaimLaneCheckouts = (quietMs = t.quiet) => {
    for (const w of deps.laneCheckouts?.() || []) {
      if (done()) break;
      if (w.alive) { keep('lane checkouts', 'its run is live (copilot.pid)'); continue; }
      if (isOpen(w.dir)) { keep('lane checkouts', 'a process has it open'); continue; }
      if (!(deps.quietSince ? deps.quietSince(w.dir, quietMs) : now - deps.changedAt(w.dir) >= quietMs)) { keep('lane checkouts', 'something in it changed in the last 24 hours'); continue; }
      const dirty = deps.dirty(w.dir);
      if (deps.gitHung?.(w.dir)) { keep('lane checkouts', 'git did not answer'); continue; }
      if (dirty) { keep('lane checkouts', 'it has uncommitted or untracked changes'); continue; }
      const pushed = deps.pushedWhy?.(w.dir);
      if (!pushed) { keep('lane checkouts', 'its HEAD is not on a remote branch'); continue; }
      if (isOpen(w.dir)) { keep('lane checkouts', 'a process has it open'); continue; }
      const n = deps.size(w.dir);
      if (!opts.dry_run) deps.removalLog?.({ dir: w.dir, kind: 'lane checkout', bytes: n, why: pushed, at: iso(now) });
      if (!opts.dry_run && !deps.removeLanded(w.dir)) { out(`could not remove lane checkout ${w.dir}`); continue; }
      reclaimed.laneBuild.push({ dir: w.dir, bytes: n }); reclaimed.laneBytes += n;
      out(`${opts.dry_run ? 'would remove' : 'removed'} lane checkout ${w.dir}: ${gib(n)} (${pushed})`);
    }
  };

  reclaimed.retention = retained;
  // Every pass, whatever the free space and in safe mode too, and first: it takes seconds, and the folder can grow by 5 GiB an hour.
  if (deps.trimSharedBuilds) {
    await timed('shared builds', async () => {
      let x; try { x = deps.trimSharedBuilds({ quiet: t.sharedBuildQuiet, publishedQuiet: t.sharedPublishedQuiet, dry: Boolean(opts.dry_run), late }); } catch (e) { out(`could not trim the shared Rust build folder: ${e.message}`); return; }
      if (!x) return;
      if (x.kept) (keeps['shared builds'] ||= {})['in use, or whether it is could not be checked'] = x.kept;
      if (x.busy) keep('shared builds', 'a build held its lock the whole time');
      if (!x.removed && !x.objects) return;
      retained.sharedBuilds = x.bytes;
      retainedTotal += x.bytes;
      out(`${opts.dry_run ? 'would remove' : 'removed'} ${x.removed} build(s) nobody used lately${x.objects ? ` and ${x.objects} object file(s) of replaced builds` : ''} from the shared Rust build folder ${x.dir}: ${gib(x.bytes)}`);
    });
  }
  // Worktree hygiene, every pass whatever the free space and in safe mode too: each step is proven recoverable first.
  const hs = t.hygiene || hygieneSettings();
  const resting = !opts.force && !opts.dry_run && before.free >= t.urgent && now < (st0.restUntil || 0) && !(typeof st0.restFree === 'number' && st0.restFree - before.free > t.dropBytes);
  if (hs.enabled && deps.hygiene) {
    await timed('hygiene', async () => {
      try { hyg = await hygiene(hs, deps.hygiene, { now, dry: Boolean(opts.dry_run), out, late, deadline: started + t.passDeadline, resting: resting && before.free < floor && !retentionDue }); }
      catch (e) { out(`hygiene stage failed: ${e.message}`); }
    });
  }
  if (before.free >= floor && !opts.force) {
    if (retentionDue) await retain();
    // Within `margin` above the floor the next busy hour can cross it, and lane worktrees add about 1 GiB each: release landed ones after an hour.
    if (retentionDue && before.free < floor + margin) {
      await timed('lane build output (near floor)', async () => { await deps.load?.(); reclaimLane(); reclaimLaneCheckouts(t.nearQuiet); });
      await timed('landed worktrees (near floor)', async () => { reclaimLanded(t.nearQuiet, '1 hour'); });
    }
    if (retentionDue) await browserCopies();
    await finishRetention();
    return await record({ action: 'ok', free: retained.gitPacks || retained.sharedBuilds || reclaimed.browserClones ? deps.usage().free : before.free, reclaimed, reclaimedBytes: retainedTotal + reclaimed.landedBytes + reclaimed.laneBytes + reclaimed.browserClones, keeps });
  }
  if (resting) {
    if (retentionDue) { await retain(); await browserCopies(); }
    await finishRetention();
    return await record({ action: 'resting', free: retained.gitPacks || retained.sharedBuilds || reclaimed.browserClones ? deps.usage().free : before.free, keeps, ...(retained.gitPacks || retained.sharedBuilds || reclaimed.browserClones ? { reclaimed, reclaimedBytes: retainedTotal + reclaimed.browserClones } : {}) });
  }

  await timed('load app state', async () => deps.load?.());
  const used = deps.appWorktrees();

  const kept = [];
  for (const c of deps.caches()) {
    if (done()) break;
    const n = deps.size(c); if (!n) continue;
    const rec = (deps.readState() || {}).caches?.[c] || {};
    const why = whyKeepCache({ open: isOpen(c), removedAt: rec.removedAt, costly: COSTLY_CACHES.some((x) => c.endsWith(x)), urgent: before.free < t.urgent }, now, t);
    if (why) {
      if (!rec.said) { out(`kept cache ${c} (${gib(n)}): ${why}`); kept.push(c); }
      continue;
    }
    // A cache another process is writing can refuse to go (ENOTEMPTY); that must not end the pass.
    if (!opts.dry_run) {
      try { deps.remove(c); } catch (e) { out(`could not remove cache ${c}: ${e.message}`); continue; }
      stamp({ caches: { ...(deps.readState() || {}).caches, [c]: { removedAt: now } } });
    }
    reclaimed.caches += n; out(`cache ${c}: ${gib(n)}`);
  }

  lap('caches');
  // Scratch is cheap to judge and often the biggest yield, so it goes before the slow per-worktree stages.
  // Safe mode still takes /private/tmp scratch (6 h quiet), and when `pruneUserTemp` is enabled also per-user temp ($TMPDIR,
  // 24 h quiet, excluding macOS/runtime system entries), each checked closed against a fresh open-file list and with every git
  // checkout clean and pushed.
  if (t.safeMode) out(`safe mode: loose work, session files, thinning, worktrees, clones and lane build output are left alone; /private/tmp${t.pruneUserTemp ? ' (6 h) and $TMPDIR (24 h)' : ''} scratch goes only when quiet${t.pruneUserTemp ? '' : ' for 6 h'}, closed and saved`);
  const scratchDirs = deps.scratch?.() || [];
  // One lsof per folder costs seconds on a loaded machine, so a pass used to run out of time a tenth of the way through
  // /private/tmp. With `openSnapshot`, the folders that pass the cheap checks are checked against one list of every open
  // file, taken again whenever it is more than `openSnapshotFresh` old, just before each removal.
  const batchOpen = t.safeMode && deps.openSnapshot;
  const closedCandidates = [];
  const scratchEnd = Date.now() + t.scratchBudget;
  // When batching open-file checks, give candidate discovery half the budget so removal always gets the other half.
  const scanEnd = batchOpen ? Date.now() + Math.floor(t.scratchBudget / 2) : scratchEnd;
  const scratchList = t.safeMode
    ? (t.pruneUserTemp
      ? scratchDirs.filter((d) => !PROTECTED_PATH.test(d) && (d.startsWith('/private/tmp/') || !USER_TEMP_SKIP.test(path.basename(d))))
      : scratchDirs.filter((d) => d.startsWith('/private/tmp/')))
    : scratchDirs;
  let scratchWaiting = 0;
  for (let i = 0; i < scratchList.length; i++) {
    const dir = scratchList[i];
    if (done()) break;
    if (Date.now() > scanEnd) { scratchWaiting += scratchList.length - i; break; }
    if (deps.protectedBy?.(dir)) { keep('scratch', 'launchd or Housesitter runs from it'); continue; }
    if (t.safeMode) {
      const quietMs = dir.startsWith('/private/tmp/') ? t.safeScratchQuiet : t.safeUserTempQuiet;
      const quiet = deps.quietSince ? deps.quietSince(dir, quietMs) : now - deps.changedAt(dir) >= quietMs;
      if (!quiet) { keep('scratch', `changed within ${Math.round(quietMs / 3600000)} h`); continue; }
      const saved = deps.scratchSaved ? deps.scratchSaved(dir) : 'its git checkouts could not be checked';
      if (saved !== true) { keep('scratch', saved); continue; }
      if (batchOpen) { closedCandidates.push(dir); continue; }
      if (isOpen(dir)) { keep('scratch', 'a process has it open'); continue; }
    } else {
      if (deps.open(dir)) { keep('scratch', 'a process has it open'); continue; }
      const quiet = deps.quietSince ? deps.quietSince(dir, t.scratchQuiet) : now - deps.changedAt(dir) >= t.scratchQuiet;
      if (!quiet) { keep('scratch', 'changed within 3 h'); continue; }
    }
    const n = deps.size(dir);
    if (!n) continue;
    if (!opts.dry_run) { try { deps.remove(dir); } catch (e) { out(`could not remove scratch ${dir}: ${e.message}`); continue; } }
    reclaimed.scratch += n; out(`${opts.dry_run ? 'would remove' : 'removed'} scratch ${dir}: ${gib(n)}`);
  }
  let openNow = null, openAt = 0;
  for (let i = 0; i < closedCandidates.length; i++) {
    const dir = closedCandidates[i];
    if (done()) break;
    if (Date.now() > scratchEnd) { scratchWaiting += closedCandidates.length - i; break; }
    const n = deps.size(dir);
    if (!n) continue;
    if (!openNow || Date.now() - openAt > t.openSnapshotFresh) { openNow = deps.openSnapshot(); openAt = Date.now(); }
    if (openNow(dir)) { keep('scratch', 'a process has it open'); continue; }
    if (!opts.dry_run) { try { deps.remove(dir); } catch (e) { out(`could not remove scratch ${dir}: ${e.message}`); continue; } }
    reclaimed.scratch += n; out(`${opts.dry_run ? 'would remove' : 'removed'} scratch ${dir}: ${gib(n)}`);
  }
  if (scratchWaiting) out(`scratch stage ended after ${Math.round(t.scratchBudget / 60000)} min; ${scratchWaiting} entry(ies) wait for the next pass`);

  lap('scratch');
  for (const dir of t.safeMode ? [] : deps.junk?.() || []) {
    if (done()) break;
    const jwhy = deps.protectedBy?.(dir) ? 'launchd or Housesitter runs from it' : used.has(dir) ? 'a session uses it' : deps.open(dir) ? 'a process has it open' : !(now - deps.changedAt(dir, 3) >= t.junkQuiet) ? 'changed within 3 days' : null;
    if (jwhy) { keep('loose', jwhy); continue; }
    const n = deps.size(dir);
    if (!opts.dry_run) { try { deps.remove(dir); } catch (e) { out(`could not remove ${dir}: ${e.message}`); continue; } }
    reclaimed.junk.push(dir); reclaimed.junked += n; out(`${opts.dry_run ? 'would remove' : 'removed'} loose work ${dir}: ${gib(n)}`);
  }

  lap('loose work');
  reclaimLane();
  await timed('lane checkouts', async () => reclaimLaneCheckouts());

  lap('lane build output');
  // Linked worktrees agents made with `git worktree add` whose work is already on origin's default branch (a squash merge
  // included). Cheap rules first; a kept one is only counted, since a Mac holds hundreds.
  reclaimLanded(t.quiet, '24 hours');

  lap('landed worktrees');
  const idle = deps.idleSessions?.() || new Set();
  for (const w of t.safeMode ? [] : deps.thinnable?.() || []) {
    if (done()) break;
    if (!idle.has(w.session)) { out(`kept ${w.dir} thick: its session is not idle`); continue; }
    if (opts.dry_run) { out(`would thin ${w.dir}`); reclaimed.thinned.push(w.dir); continue; }
    const n = deps.size(w.dir);
    if (!deps.thin(w.dir)) { out(`could not thin ${w.dir}`); continue; }
    const saved = Math.max(0, n - deps.size(w.dir));
    reclaimed.thinned.push(w.dir); reclaimed.thin += saved; out(`thinned ${w.dir}: ${gib(saved)}`);
  }

  lap('thin');
  const live = deps.liveSessions();
  for (const sdir of t.safeMode ? [] : deps.deadSessions?.() || []) {
    if (done()) break;
    const why = whyKeepSession({ live: live.has(sdir.id), open: deps.open(sdir.dir), quietFor: deps.quietFor(sdir.dir) }, t);
    if (why) continue;
    const n = sdir.heavy.reduce((a, h) => a + deps.size(h), 0); if (!n) continue;
    if (!opts.dry_run) {
      let unknown = false;
      for (const c of deps.clonesIn(sdir.heavy)) {
        let b = null;
        try {
          const g = deps.git(c, { allowInstall: false });
          if (g.unknown) unknown = true;
          else if (g.dirty || g.unpushed) { if (t.keepUnsaved) unknown = true; else b = deps.rescue(c); }
        } catch { unknown = true; }
        if (b) { reclaimed.rescued.push(b); out(`saved ${c}'s unsaved work to ${b}`); }
      }
      if (unknown) { keep('unlisted sessions', 'git did not answer or it holds unsaved work'); out(`kept the files of unlisted session ${sdir.id.slice(0, 8)}: git did not answer or it holds unsaved work`); continue; }
      for (const h of sdir.heavy) deps.remove(h);
    }
    reclaimed.sessions += n; out(`dropped the files of unlisted session ${sdir.id.slice(0, 8)}: ${gib(n)}`);
  }

  lap('unlisted sessions');
  // A listed session nobody is running, with no automation, untouched for days: only what a build or a clone gives back.
  // Dependency folders always; a clone only when every branch is on a remote and nothing is uncommitted. History stays.
  for (const s of t.safeMode ? [] : deps.idleSessionFiles?.() || []) {
    if (done()) break;
    if (deps.open(s.dir)) { out(`kept session ${s.id.slice(0, 8)}'s files: a running process has them open`); continue; }
    let n = 0;
    for (const d of deps.regenIn(s.files)) {
      const b = deps.size(d); if (!b) continue;
      if (!opts.dry_run) { try { deps.remove(d); } catch (e) { out(`could not remove ${d}: ${e.message}`); continue; } }
      n += b; out(`${opts.dry_run ? 'would remove' : 'removed'} ${d}: ${gib(b)}`);
    }
    for (const c of deps.clonesIn([s.files])) {
      if (deps.protectedBy?.(c) || deps.clone(c).unique) { out(`kept clone ${c}: it holds work that is not on a remote`); continue; }
      const b = deps.size(c); if (!b) continue;
      if (!opts.dry_run) { try { deps.remove(c); } catch (e) { out(`could not remove ${c}: ${e.message}`); continue; } }
      n += b; out(`${opts.dry_run ? 'would remove' : 'removed'} clone ${c}: ${gib(b)}`);
    }
    if (n) { reclaimed.idle.push(s.id); reclaimed.idled += n; }
  }

  lap('idle sessions');
  for (const dir of t.safeMode ? [] : deps.worktrees()) {
    if (done()) break;
    // A session still lists the worktree, but its branch is merged or gone: the work is on the remote, so only the quiet and open rules remain.
    // Never when the session is running, has an automation, coordinates others or is a drain target: its wake would find no folder.
    let pin = used.has(dir) ? (deps.sessionPin ? deps.sessionPin(dir) : 'session state unknown') : null;
    let finished = used.has(dir) && !pin && !deps.protectedBy?.(dir) && Boolean(deps.branchDone?.(dir));
    // Read only once the rest says finished: a history can be long.
    const checks = new Map();
    if (finished && (pin = deps.sessionWaits ? await deps.sessionWaits(dir, { late, deadline: started + t.passDeadline, checks }) : 'session state unknown')) finished = false;
    if (late()) break;
    const w = { dir, linked: deps.linked(dir), usedByApp: used.has(dir) && !finished, open: false, changedAt: 0, protectedBy: deps.protectedBy?.(dir) || null };
    if (w.linked && !w.usedByApp && !w.protectedBy) { w.open = deps.open(dir); if (!w.open) w.changedAt = deps.changedAt(dir); }
    const why = whyKeep(w, now, t);
    if (why) { keep('worktrees', pin ? pin.replace(/: ".*$/s, '') : why); out(`kept ${dir}: ${why}${pin ? ` (${pin})` : ''}`); continue; }
    const n = deps.size(dir);
    if (!opts.dry_run) {
      let g, b = null;
      try {
        g = deps.git(dir);
        if (!g.unknown && (g.dirty || g.unpushed)) { if (t.keepUnsaved) g = { unknown: true }; else b = deps.rescue(dir); }
      } catch { g = { unknown: true }; }
      if (g.unknown) { keep('worktrees', 'git did not answer or it holds unsaved work'); out(`kept ${dir}: git did not answer or it holds unsaved work`); continue; }
      if (b) { reclaimed.rescued.push(b); out(`saved ${dir}'s unsaved work to ${b}`); }
      // A session that still lists the folder is archived first (reversible), so none is left pointing at a missing folder.
      if (used.has(dir)) {
        if (![...checks.values()].every((current) => current())) { keep('worktrees', 'its history could not be read'); out(`kept ${dir}: session history changed`); continue; }
        if (late()) break;
        const a = await deps.archiveSessions(dir, (sid) => !late() && checks.get(sid)?.() === true);
        if (!a.ok) { out(`kept ${dir}: could not archive its session first (${a.error})`); continue; }
      }
      deps.removalLog?.({ dir, kind: 'unused worktree', bytes: n, bundle: b, at: iso(now) });
      if (deps.removeWorktree(dir) === false) { keep('worktrees', 'git worktree remove refused'); out(`kept ${dir}: git worktree remove refused`); continue; }
    }
    reclaimed.worktrees.push(dir); out(`removed worktree ${dir}: ${gib(n)}`);
  }


  lap('worktrees');
  for (const dir of t.safeMode ? [] : deps.clones?.() || []) {
    if (done()) break;
    const why = deps.protectedBy?.(dir) ? 'launchd or Housesitter runs from it' : used.has(dir) ? 'an unarchived app session uses it' : deps.open(dir) ? 'a running process has it open' : !(now - deps.changedAt(dir) >= t.cloneQuiet) ? 'something in it changed in the last 3 days' : deps.clone(dir).unique ? 'it holds work that is not on a remote' : null;
    if (why) { keep('clones', why); out(`kept clone ${dir}: ${why}`); continue; }
    const n = deps.size(dir);
    if (!opts.dry_run) deps.remove(dir);
    reclaimed.clones.push(dir); reclaimed.cloned += n; out(`removed clone ${dir}: ${gib(n)}`);
  }

  // Only a session the app does not list at all: an archived one was compressed above, and a live one is never touched.
  lap('clones');
  const hlive = deps.liveSessions();
  const hrows = await getRows();
  for (const h of deps.histories()) {
    if (done()) break;
    if (!hrows || hrows.known.has(h.id) || hlive.has(h.id) || now - h.mtime < t.quiet || h.size < t.minHistory || isOpen(h.file)) continue;
    const r = await deps.compress(h.id, { dryRun: Boolean(opts.dry_run) });
    if (!r.ok) continue;
    const saved = opts.dry_run ? r.before : r.before - r.after;
    reclaimed.histories += saved; out(`${opts.dry_run ? 'would compress' : 'compressed'} the history of unlisted session ${h.id.slice(0, 8)}: ${gib(saved)}`);
  }

  lap('unlisted histories');
  if (retentionDue) { await retain(); await browserCopies(); }
  await finishRetention();
  const after = deps.usage();
  const total = retainedTotal + reclaimed.scratch + reclaimed.browserClones + reclaimed.junked + reclaimed.landedBytes + reclaimed.laneBytes + reclaimed.idled + reclaimed.cloned + reclaimed.caches + reclaimed.histories + reclaimed.sessions + reclaimed.thinned.length;
  const res = { action: reclaimed.worktrees.length || reclaimed.landed.length || reclaimed.laneBuild.length || total ? 'pruned' : 'nothing-safe', before: before.free, after: after.free, reclaimed, reclaimedBytes: total - reclaimed.thinned.length + reclaimed.thin, keptCaches: kept, keeps, dry_run: Boolean(opts.dry_run) };
  if (opts.dry_run) return await record(res);
  const st = deps.readState() || {};
  const growers = top(st.breakdown);
  const why = Object.entries(keeps).map(([c, r]) => `${c}: ${Object.entries(r).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${n} ${k}`).join(', ')}`).join('; ');
  if (why) out(`kept, by reason (${why})`);
  const tail = `${retained.gitPacks ? ` ${packs.message}.` : ''}${why ? ` Kept, by reason: ${why}.` : ''}${kept.length ? ` Kept ${kept.length} cache(s) in use (${kept.map((c) => path.basename(c)).join(', ')}): removing them again would only make the next run download them.` : ''}${growers ? ` Biggest sources: ${growers}.` : ''}`;
  // Said at most once a day while still under the floor, whatever a pass reclaimed: an hourly report of a few GiB of
  // scratch filled the agent's queue (362 messages on the mini by 2026-12-01) and buried an owner's request in it.
  if (kept.length || now - (st.toldAt || 0) >= t.nag || (res.action === 'pruned' && after.free >= floor)) {
    await deps.tell(res.action === 'pruned' ? `Free space was ${gib(before.free)}, below the ${gib(floor)} floor; disk prune reclaimed caches ${gib(reclaimed.caches)}, ${reclaimed.thinned.length} idle worktree(s) made sparse (${gib(reclaimed.thin)}), files of unlisted sessions ${gib(reclaimed.sessions)}, ${reclaimed.laneBuild.length} lane build output folder(s) (${gib(reclaimed.laneBytes)}), ${reclaimed.landed.length} landed worktree(s) (${gib(reclaimed.landedBytes)}), ${reclaimed.worktrees.length} unused worktree(s), ${reclaimed.clones.length} rebuildable clone(s) (${gib(reclaimed.cloned)}), scratch in the temp folders ${gib(reclaimed.scratch)}, ${reclaimed.junk.length} loose folder(s) of old work under ~/code (${gib(reclaimed.junked)}), regenerable files of ${reclaimed.idle.length} idle session(s) (${gib(reclaimed.idled)}), compressed histories ${gib(reclaimed.histories)}; now ${gib(after.free)} free.${reclaimed.rescued.length ? ` Unsaved work from ${reclaimed.rescued.length} worktree(s) was saved under ~/AgentBundles/disk-rescue.` : ''}${after.free < floor ? ' Still under the floor: what is left is not safe to prune without Ari.' : ''}${tail}` : `Free space is ${gib(after.free)}, under the ${gib(floor)} floor, and disk prune found nothing safe to remove. What is left belongs to Ari or to live sessions.${tail}`);
    st.toldAt = now;
  }
  // Told, so not again: launchd runs with --quiet, so this message is the only place a keep is said.
  if (kept.length) st.caches = { ...st.caches, ...Object.fromEntries(kept.map((c) => [c, { ...st.caches?.[c], said: true }])) };
  // A pass that ends still under the floor rests too: the next one, ten minutes later, would scan the same disk (lsof,
  // du, find on a loaded Mac) to find the same nothing. Only when space is critically low does every pass run.
  if (res.action === 'nothing-safe' || (after.free < floor && after.free >= t.urgent)) { st.restUntil = now + t.rest; st.restFree = after.free; } else { delete st.restUntil; delete st.restFree; }
  const rec = await record(res);
  // record() may have stamped a breakdown and its peak; keep them rather than the copy read before it.
  const fresh = deps.readState() || {};
  deps.writeState({ ...st, ...(fresh.breakdown ? { breakdown: fresh.breakdown } : {}), ...(fresh.peakFree ? { peakFree: fresh.peakFree } : {}), ...(retainedTotal ? { retention: { at: iso(now), reclaimedBytes: retainedTotal, ...retained } } : {}), lastPass: { at: iso(now), ...rec } });
  return rec;
}

// ---------- the real world ----------

const sh = (cmd, args, o = {}) => spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 1 << 26, ...o });
// Git maintenance yields disk and CPU to the sessions.
const background = (cmd, args) => (fs.existsSync('/usr/sbin/taskpolicy')
  ? ['/usr/sbin/taskpolicy', ['-b', '/usr/bin/nice', '-n', '10', cmd, ...args]]
  : ['/usr/bin/nice', ['-n', '10', cmd, ...args]]);

// Both the daily breakdown and check-in leave the folders macOS asks the user's permission to read alone.
const personal = ['Desktop', 'Documents', 'Downloads', 'Movies', 'Music', 'Pictures', 'Public'];
const kids = (dir, skip) => {
  try { return fs.readdirSync(dir).filter((n) => !skip.includes(n)).map((n) => [path.join(dir, n), n]); }
  catch (e) { if (e.code !== 'ENOENT') console.error(`Could not list disk usage folders (${e.code}).`); return []; }
};

/** How big each top-level folder is, for the check-in's disk warning (disk-warning.mjs). Measures only directories, without following links,
 * crossing to another volume, opening session histories or updating the cleaner's index. `atLeast` names those with a part that
 * can't be read, and `missed` those that took too long. `onFolder` gets the result so far after each.
 * `nice` alone, never `background`: on a Mac at 13 times its processors' load, taskpolicy -b held one 5 MB folder for six minutes,
 * and a busy Mac is the one that fills. */
export function measureFolders({ home = os.homedir(), budget, onFolder = () => {} }) {
  const sizes = {}, atLeast = [], missed = [], seen = new Set(), until = performance.now() + budget, device = fs.statSync(home).dev;
  const local = (dir) => {
    let st;
    try { st = fs.lstatSync(dir, { throwIfNoEntry: false }); }
    catch { return null; }
    return st?.isDirectory() && st.dev === device ? st : null;
  };
  const roots = [[os.tmpdir(), '$TMPDIR'], ['/private/tmp', '/private/tmp']];
  const add = (name) => roots.push([path.join(home, name), `~/${name}`]);
  add('AgentBundles');
  add('code');
  if (local(path.join(home, '.copilot'))) {
    add('.copilot/session-state');
    add('.copilot/copilot-worktrees');
    for (const [, n] of kids(path.join(home, '.copilot'), ['session-state', 'copilot-worktrees'])) add(`.copilot/${n}`);
  }
  if (local(path.join(home, 'Library'))) {
    for (const n of ['Caches', 'Developer', 'Metadata', 'pnpm']) add(`Library/${n}`);
  }
  const skip = [...personal, '.Trash', 'Library', '.copilot'].map((n) => n.toLowerCase());
  for (const [, n] of kids(home, [])) if (!skip.includes(n.toLowerCase())) add(n);
  roots.push(['/opt', '/opt'], ['/Applications', '/Applications']);
  const slow = [];
  const look = (dir, name, cap) => {
    const timeout = Math.floor(Math.min(cap, until - performance.now()));
    const r = timeout > 0 ? sh('/usr/bin/nice', ['-n', '10', '/usr/bin/du', '-skx', dir], { timeout, killSignal: 'SIGKILL' }) : null;
    const kb = /^(\d+)\s/.exec(r?.stdout)?.[1];
    if (!kb || r.error || r.signal) return false;
    sizes[name] = Number(kb) * 1024;
    if (r.status !== 0) atLeast.push(name); // du leaves out what it may not read, and still gives the rest
    return true;
  };
  for (const [dir, name] of roots) {
    const st = local(dir);
    if (!st || seen.has(st.ino)) continue;
    seen.add(st.ino);
    // No one folder may use up the time of all the others: a slow one gets a second, longer look at the end.
    if (!look(dir, name, budget / 20)) { slow.push([dir, name]); missed.push(name); }
    onFolder({ sizes, atLeast, missed });
  }
  for (const [dir, name] of slow) {
    if (look(dir, name, budget / 3)) missed.splice(missed.indexOf(name), 1);
    onFolder({ sizes, atLeast, missed });
  }
  return { sizes, atLeast, missed };
}

// Without `device`, a walk that `until` cuts short returns what it had counted.
const sizeOf = (p, { device, until, clock } = {}) => {
  const seen = new Set();
  let total = 0;
  const stack = [p];
  while (stack.length) {
    const cur = stack.pop();
    if (device != null && clock() >= until) throw new Error('object store measurement timed out');
    if (device == null && Date.now() > until) break;
    let st; try { st = fs.lstatSync(cur); } catch (e) { if (device != null) throw e; continue; }
    if (device != null && (st.dev !== device || st.isSymbolicLink() || !Number.isSafeInteger(st.blocks))) throw new Error('cannot verify object store allocation');
    if (st.nlink > 1 && !st.isDirectory()) {
      const key = `${st.dev}:${st.ino}`;
      if (seen.has(key)) continue;
      seen.add(key);
    }
    total += (st.blocks || 0) * 512;
    if (!st.isDirectory()) continue;
    let ents; try { ents = fs.readdirSync(cur); } catch (e) { if (device != null) throw e; continue; }
    for (const n of ents) stack.push(path.join(cur, n));
  }
  return total;
};

// Run folders of the lane pool: each holds one run's checkouts, and `<laneHome>/runs/<run>/copilot.pid` names its live process.
// A pid file that is missing or names a dead process is a stopped run; one that cannot be read as a pid counts as live.
// Idle build output: what each hourly retention removes and all `housesitter build-sweep` runs. Build folders found in every
// worktree git lists for the repositories under the repo roots (Orca's and plain `git worktree add` ones alike), and in the app's
// worktrees, the lane pool and temp folders (`buildOutputsIn` says which folders count); Rust builds those checkouts link to outside
// themselves, and ones there whose checkout is gone (`linkedBuildsIn`); standalone Cargo target folders where agents keep work (`agentFolders`, `sessionFiles`); dead-PID `.seeding-` / `.gone-` leftovers under ~/.cache/tandem-engine-target. A folder goes only when git ignores it,
// no cargo or rustc names its checkout, nothing in its checkout changed for `buildOutputQuiet`, and no process has a file open in
// (or works in) its checkout; with `folderOnly`, the last two look at the folder alone. Source, commits and the checkout itself stay;
// the next build makes the folder again. With `folderOnly`, quiet Claude session scratch goes too (`sessionKeep` says when).
// With `turn` (`sweepTurns`), each list starts where the last run ran out of time, package caches after the builds.
// Returns { removed, bytes, open, scratchKept }: `open` names the processes that kept a folder, `scratchKept` why quiet scratch stayed.
export function sweepBuildOutput({ t, deps, dry, out, keep, isOpen, late = () => false, stageEnd: givenEnd, turn = null }) {
  const K = 'idle build output', removed = [], open = [], scratchKept = [], quiet = new Map(), began = Date.now();
  let bytes = 0, waiting = 0, stageEnd = givenEnd ?? began + t.buildOutputBudget;
  const wait = (dir) => { waiting++; keep(K, 'out of time; it waits for the next run', dir); };
  const held = (dir) => (PROTECTED_PATH.test(dir) ? 'it is under AgentBundles or a vault' : (deps.protectedDirect || deps.protectedBy)?.(dir) ? 'launchd or Housesitter runs from it' : null);
  // Sized first, so the open-file check is the last thing before the removal.
  const take = (dir, what, scope = dir, whose = 'it', remove = deps.remove, link = null) => {
    const n = deps.size(dir), by = isOpen(scope) || (scope !== dir && !dir.startsWith(`${scope}/`) && isOpen(dir)) || (link && deps.named?.(link)), pids = [by].flat().filter(Number.isInteger);
    if (by) { keep(K, `a process has ${whose} open`, dir); open.push({ dir, pids }); out(`kept ${what} ${dir}: ${pids.length ? `pid ${pids.join(', ')} has` : 'a process may have'} ${whose} open`); return; }
    if (!dry) { try { remove(dir); } catch (e) { out(`could not remove ${what} ${dir}: ${e.message}`); return e.message; } }
    bytes += n; removed.push({ dir, bytes: n });
    out(`${dry ? 'would remove' : 'removed'} ${what} ${dir}: ${gib(n)}`);
  };
  for (const x of deps.tandemCacheTemps?.() || []) {
    if (late()) break;
    const why = held(x.dir) || (x.alive ? 'its seeder process is still alive' : null);
    if (why) { keep(K, why, x.dir); continue; }
    if (Date.now() > stageEnd) { wait(x.dir); continue; }
    take(x.dir, `stale tandem cache temp (pid ${x.pid} gone)`);
  }
  // With one end for both, the search leaves the removals a quarter of the time.
  const search = { until: givenEnd ? givenEnd - Math.max(0, givenEnd - Date.now()) / 4 : Date.now() + t.buildSearchBudget };
  let outputs = deps.buildOutputs?.(turn ? { ...search, from: turn.from('search'), onCut: (dir) => turn.cut('search', dir) } : search) || [];
  turn?.done('search');
  const keyOf = (x) => (x.cache ? '~' : '') + x.dir;
  if (turn) {
    const from = turn.from('builds'), caches = outputs.filter((x) => x.cache), builds = outputs.filter((x) => !x.cache);
    outputs = from?.startsWith('~') ? [...inTurn(caches, from, keyOf), ...builds] : [...inTurn(builds, from, keyOf), ...caches];
  }
  stageEnd = givenEnd ?? Date.now() + t.buildOutputBudget;
  const cmds = outputs.length ? deps.buildCommands?.() : [];
  if (!cmds) keep(K, 'ps did not answer');
  for (const [n, x] of (cmds ? outputs : []).entries()) {
    if (late()) { turn?.cut('builds', keyOf(x)); break; }
    const root = x.checkout || x.dir, scope = t.folderOnly ? x.dir : root, what = scope === x.dir ? 'it' : 'its checkout';
    const building = (d) => cmds.some((c) => c.includes(`${d}/`) || c.endsWith(d) || c.includes(`${d} `));
    const why = held(x.dir) || (x.link && held(x.link)) || x.keep || (building(root) || (x.link && building(x.dir)) ? `a build is running in ${x.checkout ? 'its checkout' : 'it'}` : null);
    if (why) { keep(K, why, x.dir); continue; }
    if (Date.now() > stageEnd) { turn?.cut('builds', keyOf(x)); wait(x.dir); continue; }
    const quietMs = (x.standalone || x.loose) && t.safeMode ? t.safeBuildOutputQuiet : t.buildOutputQuiet;
    const isQuiet = (d) => {
      // Deleting its node_modules must not keep an idle checkout's build another two hours; anything else is judged by every time in it.
      if (!quiet.has(d)) quiet.set(d, deps.quietSince ? deps.quietSince(d, quietMs, { byGit: Boolean(x.checkout) && d === x.checkout }) : deps.quietFor(d, quietMs) >= quietMs);
      return quiet.get(d);
    };
    const calm = isQuiet(scope) && (!x.link || isQuiet(x.dir));
    // The time ran out while it was looked at. One too slow for a whole run must not come first again in the next.
    if (Date.now() > stageEnd) { turn?.cut('builds', keyOf(outputs[n || 1] || x)); wait(x.dir); continue; }
    if (!calm) { keep(K, `${what} changed within ${quietMs / 3600000} h`, x.dir); continue; }
    // For a linked build, git is asked about the link: that is what the checkout holds.
    if (!x.standalone && !x.owner && !deps.ignored?.(x.link || x.dir)) { keep(K, 'git does not ignore it', x.dir); continue; }
    take(x.dir, x.owner ? 'build of a checkout that is gone' : 'idle build output', scope, what, x.link || x.owner ? () => removeLinkedBuild(x, deps.remove) : undefined, x.link);
  }
  if (cmds) turn?.done('builds');
  const scratch = (t.folderOnly && deps.sessionScratch?.()) || [];
  for (const dir of turn ? inTurn(scratch, turn.from('sessions')) : scratch) {
    if (late()) { turn?.cut('sessions', dir); break; }
    if (Date.now() > stageEnd) { turn?.cut('sessions', dir); wait(dir); continue; }
    const kept = held(dir) || deps.sessionKeep(dir, t.sessionScratchQuiet), why = kept || take(dir, 'quiet session scratch', dir, 'it', (d) => deps.removeSession(d));
    if (!why) continue;
    keep(K, `session scratch: ${why}`, dir);
    if (!/ changed within /.test(why)) { scratchKept.push({ dir, why }); out(`kept session scratch ${dir}: ${why}`); }
  }
  if (t.folderOnly && deps.sessionScratch) turn?.done('sessions');
  if (removed.length) out(`${dry ? 'would reclaim' : 'reclaimed'} ${gib(bytes)} from ${removed.length} idle folder(s)`);
  if (waiting) out(`build output stage ended after ${Math.max(0, Math.round((stageEnd - began) / 60000))} min; ${waiting} folder(s) wait for the next run`);
  return { removed, bytes, open, scratchKept };
}

const COLIMA_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;
const handedOffColimaGrants = new WeakMap();

// Only the report-only simulation supplies creation-time grants and the in-memory inventory,
// including stopped instances. A name alone cannot authorize a replacement disk.
function disposableColimaDisk({ permissions, inventory }, profile, data) {
  if (!(permissions instanceof Map)) return false;
  const grant = permissions.get(profile);
  if (grant?.disposable !== true || grant.profile !== profile || !throwawayGrantAvailable(grant) ||
      handedOffColimaGrants.get(permissions)?.has(colimaDiskIdentity(grant))) return false;
  for (const field of ['dev', 'ino', 'birthtimeNs']) {
    if (typeof data[field] !== 'bigint' || data[field] <= 0n || grant[field] !== data[field]) return false;
  }
  if (typeof data.ctimeNs !== 'bigint' || inventory?.complete !== true || !Array.isArray(inventory.instances)) return false;
  const aliases = [profile.toLowerCase(), `colima-${profile.toLowerCase()}`];
  const unrelated = (name) => typeof name === 'string' && COLIMA_NAME.test(name) && !aliases.includes(name.toLowerCase());
  for (const instance of inventory.instances) {
    if (!unrelated(instance?.name) || !Array.isArray(instance.disks)) return false;
    for (const disk of instance.disks) if (!unrelated(disk)) return false;
  }
  return true;
}

// Colima keeps container data for reuse after deleting a profile. Even a disk without a matching
// instance can belong to another instance. Measure only metadata; never pass these paths to take() or remove().
function retainedColima(deps, until, simulation) {
  const { root, volume, custom, xdg, protection } = deps.colima;
  const lima = path.join(root, '_lima'), disks = path.join(lima, '_disks');
  const report = { retained_disks: 0, allocated_bytes: 0, incomplete: false };
  const incomplete = () => ({ ...report, incomplete: true });
  const stat = (p) => fs.lstatSync(p, { bigint: true, throwIfNoEntry: false });
  const unchanged = (p, before) => {
    const after = stat(p);
    return after && before.dev === after.dev && before.ino === after.ino && before.birthtimeNs === after.birthtimeNs &&
      before.ctimeNs === after.ctimeNs && before.nlink === after.nlink && before.blocks === after.blocks && before.size === after.size;
  };
  const parents = [];
  let names, device;
  const stable = () => {
    const mount = stat(volume);
    return mount?.isDirectory() && mount.dev === device && parents.every(([p, st]) => unchanged(p, st));
  };
  // A later failed read cannot clear a protection already seen in this sweep.
  const protectedPaths = new Set();
  const scanJobs = () => {
    const jobs = protection(stat, until);
    if (jobs) for (const p of jobs.paths) protectedPaths.add(p.toLowerCase());
    return jobs;
  };
  const held = (file) => {
    for (let p = file.toLowerCase(); p !== path.dirname(p); p = path.dirname(p)) {
      if (protectedPaths.has(p)) return true;
    }
    return false;
  };
  if (custom || Date.now() >= until) return incomplete();
  try {
    for (const p of [root, lima, disks]) {
      const st = stat(p);
      if (!st) return p === root && xdg ? incomplete() : null;
      if (p === root) {
        const mount = stat(volume);
        if (!mount?.isDirectory()) return incomplete();
        device = mount.dev;
      }
      if (!st.isDirectory() || st.dev !== device) return incomplete();
      parents.push([p, st]);
    }
    names = fs.readdirSync(disks);
  } catch (e) {
    if (!colimaProbeError(e)) throw e;
    return incomplete();
  }
  for (const name of names) {
    if (Date.now() >= until) { report.incomplete = true; break; }
    if (!name.startsWith('colima-') || /vault/i.test(name)) continue;
    const profile = name.slice('colima-'.length), dir = path.join(disks, name), file = path.join(dir, 'datadisk');
    if (/^(default|colima)$/i.test(profile) || PROTECTED_PATH.test(profile) || PROTECTED_PATH.test(dir)) continue;
    if (!COLIMA_NAME.test(profile)) { report.incomplete = true; continue; }
    const references = [path.join(lima, name), path.join(lima, profile), path.join(root, profile), path.join(root, name), path.join(dir, 'in_use_by')];
    try {
      if (!stable()) { report.incomplete = true; break; }
      const folder = stat(dir);
      if (!folder?.isDirectory() || folder.dev !== device) { report.incomplete = true; continue; }
      if (references.some(stat)) continue;
      const exclusions = scanJobs();
      if (!exclusions) return incomplete();
      const complete = exclusions.incomplete === false && typeof exclusions.evidence === 'string' && exclusions.evidence.length > 0;
      if (!complete) report.incomplete = true;
      if (held(file)) continue;
      const files = fs.readdirSync(dir);
      const data = stat(file);
      if (files.length !== 1 || files[0] !== 'datadisk' || !data?.isFile() || data.dev !== folder.dev || data.nlink !== 1n) { report.incomplete = true; continue; }
      const bytes = Number(data.blocks) * 512;
      if (!Number.isSafeInteger(report.allocated_bytes + bytes) || bytes < 0 || Date.now() >= until) { report.incomplete = true; continue; }
      const checkOpen = () => deps.openFresh?.(file, { until, checkedFile: true });
      const intact = () => unchanged(dir, folder) && unchanged(file, data) && !references.some(stat);
      const candidate = simulation && complete && disposableColimaDisk(simulation, profile, data);
      const open = checkOpen();
      if (Date.now() >= until || !stable()) { report.incomplete = true; break; }
      if (Array.isArray(open) && open.length) continue;
      if (open !== false || !intact()) { report.incomplete = true; continue; }
      if (candidate) {
        const current = scanJobs();
        if (current?.incomplete !== false || current.evidence !== exclusions.evidence || held(file) || Date.now() >= until || checkOpen() !== false ||
            !current.stillCurrent?.() ||
            !stable() || !intact() || simulation !== deps.colima.simulation ||
            !disposableColimaDisk(simulation, profile, data) || Date.now() >= until) {
          report.incomplete = true;
          continue;
        }
        const grant = simulation.permissions.get(profile);
        if (!handedOffColimaGrants.has(simulation.permissions)) handedOffColimaGrants.set(simulation.permissions, new Set());
        handedOffColimaGrants.get(simulation.permissions).add(colimaDiskIdentity(grant));
        consumeThrowawayGrant(grant);
        simulation.permissions.delete(profile);
        simulation.record(name);
      }
      report.retained_disks++;
      report.allocated_bytes += bytes;
    } catch (e) {
      if (!colimaProbeError(e)) throw e;
      report.incomplete = true;
    }
  }
  return report;
}

// `housesitter build-sweep`: only the idle-build-output stage, for a Mac that runs no full disk prune. With `if_due` (its launchd
// job, every ten minutes) it runs daily, and every time free space is under the floor. There an agent sitting in a checkout does not
// keep a build nobody uses: each folder, package caches included, is judged by itself after `buildSweepLowQuiet`, until free space is
// back at floor + margin; quiet scratch of ended Claude sessions goes last. Each search goes on in the next run from where the time ran out, and
// the row names the largest folders that stayed; those it had no time to check come first in the next run. A fresh `lsof +D` right before each removal spares what a process uses. Each real run logs one row.
export async function buildSweep(opts, deps, say = () => {}) {
  const t = { ...DP, buildOutputBudget: DP.buildSweepBudget, ...(opts.t || {}) };
  const now = deps.now(), before = deps.usage(), read = deps.readSweep() || {}, last = read.at || 0, floor = floorOf(t, before.size), given = deps, sources = deps.buildOutputs;
  const low = before.free < floor, due = low ? `free space ${gib(before.free)} is under ${gib(floor)}` : now - last >= t.buildSweepEvery ? 'daily run' : null;
  if (opts.if_due && !due) return { action: 'not-due', free: before.free, last: last ? iso(last) : null };
  if (low) {
    Object.assign(t, { buildOutputQuiet: t.buildSweepLowQuiet, folderOnly: true });
    const caches = deps.caches().filter((c) => before.free < t.urgent || !COSTLY_CACHES.some((x) => c.endsWith(x)));
    deps = { ...deps, buildOutputs: (o) => [...sources(o), ...caches.map((dir) => ({ dir, standalone: true, cache: true }))] };
  }
  const late = () => low && opts.if_due && deps.usage().free >= floor + marginOf(t, before.size);
  let memory = read;
  const keeps = {}, stayed = new Map(), turns = sweepTurns(read.next);
  const stay = (dir, why) => { if (dir) stayed.set(dir, why); };
  const keep = (_, why, dir) => { keeps[why] = (keeps[why] || 0) + 1; stay(dir, why); };
  const out = (m) => say(`${iso(now)} build-sweep: ${m}`), dry = opts.dry_run, preview = {};
  const counter = (kept) => (why) => { kept[why] = (kept[why] || 0) + 1; };
  // What a stage removed counts when its setting is on; a preview keeps the others' apart, to say what they would remove.
  const stages = [
    { name: 'idle_agents', label: 'temp folder', on: t.idleAgents, has: given.idle, run: (until, say) => sweepTempFolders({ t, deps: given, now, dry, late, until, stay, turn: turns('temp_'), ahead: memory.unchecked, out: say }) },
    { name: 'idle_agents', label: 'idle agents', on: t.idleAgents, has: given.idle, run: (until, say) => sweepIdleAgents({ t, deps: given, now, dry, late, stageEnd: until, done: [...r.removed, ...(preview.idle_agents?.removed || [])], stay, turn: turns('idle_'), ahead: memory.unchecked, out: say }) },
    { name: 'idle_simulators', label: 'simulator', on: t.idleSimulators, has: given.simulators, run: (until, say, kept) => sweepIdleSimulators({ sims: given.simulators, processes: given.idle().processes, now, quiet: t.idleAgentQuiet, dry, late, until, keep: counter(kept), out: say }) },
    { name: 'session_images', label: 'disk image', on: t.sessionImages, has: given.sessionImages, run: (until, say, kept) => sweepSessionImages({ deps: { processes: given.idle().processes, ...given.sessionImages }, now, quiet: t.sessionImageQuiet, dry, held: (p) => HELD.test(p), late, until, keep: counter(kept), out: say }) },
  ].filter((s) => s.has && (s.on || dry)).sort((a, b) => Number(b.on) - Number(a.on)); // a preview does what is on first: nobody waits for the rest to see it
  // Every stage leaves the ones after it their share, and has its own from when it starts, however long a slow call before it took.
  const end = Date.now() + t.buildOutputBudget, share = Math.min(t.buildSweepStage, t.buildOutputBudget / (stages.length + 1));
  const until = (after) => { const at = Math.max(end - after * share, Date.now() + share); deps.endBy?.(at); return at; };
  // Saved after each stage, so a run that is cut short loses only the stage it was in. `at` stays the last whole run's.
  const write = (o) => { if (dry) return false; try { deps.writeSweep(o); return true; } catch (e) { out(`could not save where this run is (${e.code || e.message})`); return false; } };
  const save = () => write({ ...memory, next: turns.all() });
  // Those that `sweepHardStop` had to end are passed over once, or the stages after them would never have their turn. That is saved
  // first: on a disk too full to save it, they run. When this run gets stuck too, `passed` has the next one pass over them all.
  const { stuck, passed: _, ...rest } = read, passing = Boolean(stuck?.length) && write({ ...rest, passed: stuck });
  memory = passing ? { ...rest, passed: stuck } : rest;
  const starts = (label) => {
    if (passing && stuck.includes(label)) {
      keeps[`${label}: a run got stuck in it, so this one passed it over`] = 1;
      out(`passed over ${label}: a run got stuck in it; the next one tries it again`);
      return false;
    }
    opts.onStage?.(label);
    return true;
  };
  let r = { removed: [], bytes: 0, open: [], scratchKept: [] };
  if (starts('build output')) {
    r = sweepBuildOutput({ t, deps, dry, out, keep, isOpen: deps.openFresh, late, stageEnd: until(stages.length), turn: turns('') });
    save();
  }
  for (const [i, s] of stages.entries()) {
    if (!starts(s.label)) continue;
    const kept = {}, x = { kept, ...s.run(until(stages.length - 1 - i), s.on ? out : (m) => out(`with disk_prune.${s.name} on: ${m}`), kept) };
    save();
    if (!s.on) {
      const p = preview[s.name] ??= { ...x, removed: [], bytes: 0, kept: {} };
      p.removed.push(...x.removed); p.bytes += x.bytes; if (x.hollow) p.hollow = x.hollow;
      for (const [k, v] of Object.entries(x.kept)) p.kept[s.label === 'temp folder' ? `temp folder: ${k}` : k] = v;
      continue;
    }
    r.removed.push(...x.removed); r.bytes += x.bytes; if (x.hollow) r.hollow = x.hollow; r.open.push(...(x.open || []));
    for (const [k, v] of Object.entries(x.kept)) keeps[`${s.label}: ${k}`] = v;
  }
  // These copies often share almost every block. They still go, but never ahead of the substantive candidates.
  if (starts('browser copies')) {
    const browsers = sweepBrowserCopies({ t, deps: given, now, dry, late, until: until(0), keep: (why, dir) => keep(null, `browser copy: ${why}`, dir), out });
    r.removed.push(...browsers.removed); r.bytes += browsers.bytes;
    save();
  }
  deps.endBy?.(Infinity);
  const measured = starts('the end');
  const row = { at: iso(now), why: due || 'asked', free_before: before.free, free_after: opts.dry_run ? before.free : deps.usage().free, freed: r.bytes, removed: r.removed, ...(r.hollow ? { removed_without_files: r.hollow } : {}), kept: keeps, open: r.open, scratch_kept: r.scratchKept };
  if (measured && low && !t.safeMode && deps.colima && row.free_after < floor + marginOf(t, before.size)) {
    const c = retainedColima(deps, end, opts.dry_run ? undefined : deps.colima.simulation);
    if (c?.retained_disks || c?.incomplete) {
      row.colima = c;
      const kept = c.retained_disks ? `kept ${c.retained_disks} Colima data disk${c.retained_disks === 1 ? '' : 's'} without a matching instance folder (${gib(c.allocated_bytes)} allocated; APFS blocks may be shared). No visible open handle was found. ` : '';
      const check = c.retained_disks ? 'Check ~/.colima/_lima/_disks against your test records. Another instance may use the data.' : 'Check your Colima settings and test records.';
      out(`${kept}${c.incomplete ? 'Colima check incomplete. ' : ''}${check}`);
    }
  }
  if (!dry && measured) {
    const largest = largestKept({ deps: given, stayed, last: memory.largest, until: Date.now() + t.keptMeasure, turn: turns('') });
    if (largest.length) row.largest_kept = largest;
    for (const x of largest.slice(0, 3)) out(`one of the largest kept: ${x.dir}, ${x.at_least ? 'at least ' : ''}${gib(x.bytes)}: ${x.why}`);
  }
  const { idle_agents: idle, idle_simulators: sims, session_images: images } = preview;
  if (dry) return { action: 'preview', ...row, ...(idle?.removed.length || idle?.hollow || Object.keys(idle?.kept || {}).length ? { with_idle_agents: idle } : {}), ...(sims?.removed.length ? { with_idle_simulators: sims } : {}), ...(images?.removed.length ? { with_session_images: images } : {}) };
  const largest = row.largest_kept || [];
  write({ at: now, next: turns.all(), largest: largest.map((x) => x.dir), unchecked: largest.filter((x) => x.bytes >= SAVE.worth && x.why.endsWith(NO_TIME)).map((x) => x.dir) });
  try { deps.sweepLog(row); } catch (e) { out(`could not log this run (${e.code || e.message})`); }
  return { action: 'swept', ...row };
}

/** `buildSweep`, ended by `hardStop` when it gets stuck. That starts with the first stage, so a check that finds nothing due starts none. */
export async function runBuildSweep(opts, deps, say, hardStop = sweepHardStop) {
  let stop = null;
  const onStage = opts.dry_run ? undefined : (name) => { stop ??= hardStop(); stop.stage(name); };
  try { return await buildSweep({ ...opts, onStage }, { ...deps, setAside: (dirs) => stop?.aside(dirs) }, say); } finally { await stop?.done(); }
}

// Ends a build-sweep that is still running after `ms`, whatever call it is stuck in: the sweep never lets go of its own thread, so a
// timer there could not fire. The log says which stage it was in, the next run passes that one over, and this counts as the last run, so
// launchd doesn't start the same one ten minutes later. What it had set aside gets its name back first; the sweep never deletes under
// that name, so one that is only slow loses nothing by it. Time the Mac slept doesn't count: a tick that comes late counts as two.
export function sweepHardStop({ ms = DP.buildSweepHardStop, home = os.homedir(), state = stateDir(home) } = {}) {
  const w = new Worker(`
    const { workerData: d, parentPort } = require('node:worker_threads'), fs = require('node:fs'), path = require('node:path'), began = new Date();
    let stage = 'the start', aside = [], awake = 0, seen = Date.now();
    parentPort.on('message', (m) => { if (Array.isArray(m)) aside = m; else stage = m; });
    const step = d.ms / 50, tick = setInterval(() => {
      const t = Date.now(); awake += Math.max(0, Math.min(t - seen, 2 * step)); seen = t;
      if (awake < d.ms) return;
      clearInterval(tick);
      try {
        let last = {}; try { last = JSON.parse(fs.readFileSync(d.file, 'utf8')); } catch { /* none yet */ }
        fs.mkdirSync(path.dirname(d.file), { recursive: true });
        fs.writeFileSync(d.file + '.stop', JSON.stringify({ ...last, at: Date.now(), stuck: [...new Set([...(last.passed || []), ...(last.stuck || []), stage])], passed: undefined })); fs.renameSync(d.file + '.stop', d.file);
      } catch { /* the next run comes sooner */ }
      try {
        fs.mkdirSync(path.dirname(d.log), { recursive: true });
        fs.appendFileSync(d.log, JSON.stringify({ at: began.toISOString(), action: 'hung', ms: Date.now() - began, stage }) + '\\n');
      } catch { /* a courtesy */ }
      const end = () => process.kill(process.pid, 'SIGKILL');
      setTimeout(end, 5000); // a rename can be stuck too
      Promise.all(aside.map((dir) => new Promise((ok) => fs.lstat(dir, (e) => (e?.code === 'ENOENT' ? fs.rename(dir + d.mark, dir, ok) : ok()))))).then(end);
    }, step);
  `, { eval: true, execArgv: [], workerData: { ms, mark: ASIDE, file: path.join(state, 'build-sweep.json'), log: path.join(home, 'Library', 'Logs', 'housesitter', 'build-sweep.jsonl') } });
  w.on('error', () => {}); // without it a sweep still ends by its own times
  w.unref();
  return { stage: (name) => w.postMessage(name), aside: (dirs) => w.postMessage(dirs), done: () => w.terminate() };
}

// Where each list of a sweep starts: at the entry the last run ran out of time at. A list that wasn't gone through keeps its place.
function sweepTurns(last = {}) {
  const next = {}, turns = (p) => ({ from: (n) => last?.[p + n] ?? null, cut: (n, key) => { next[p + n] ??= key; }, done: (n) => { next[p + n] ??= null; } });
  turns.all = () => ({ ...last, ...next });
  return turns;
}

function removeBrowserCopy(deps, dir, dry, out) {
  const allocated_bytes = deps.size(dir);
  if (deps.timeUp?.()) return null; // the size may be only the part that was counted, and it caps what is reported as freed
  if (dry) return { dir, bytes: 0, allocated_bytes, browser_copy: true };
  const sample = () => {
    const s = deps.browserSpace(dir);
    if (!Number.isSafeInteger(s?.free) || s.free < 0 || s.device == null) throw new Error('browser-copy free space could not be measured');
    return s;
  };
  const before = sample();
  deps.remove(dir);
  try {
    const after = sample();
    if (after.device !== before.device) throw new Error('browser-copy volume changed');
    // This is observed gain, not an exclusive-block estimate. Concurrent writes can hide gains;
    // concurrent deletions can inflate them, but never beyond the allocation removed.
    return { dir, bytes: Math.min(allocated_bytes, Math.max(0, after.free - before.free)), allocated_bytes, browser_copy: true };
  } catch (e) {
    out(`removed browser copy ${dir}, but its disk gain is unknown: ${e.message}; try housesitter build-sweep --dry-run`);
    return { dir, bytes: 0, allocated_bytes, browser_copy: true, unmeasured: true };
  }
}

// Chromium browsers leave a copy of themselves in the user's temp folder at each launch: one goes when unchanged for an hour and closed.
function sweepBrowserCopies({ t, deps, now, dry, late, until, keep, out }) {
  const removed = [];
  let bytes = 0, open = null, at = 0;
  for (const dir of deps.leakedClones?.({ own: true }) || []) {
    if (late()) break;
    if (Date.now() > until) { keep('out of time; it waits for the next run', dir); continue; }
    if (now - (deps.mtimeOf?.(dir) ?? deps.changedAt(dir)) < t.leakedCloneQuiet) { keep('it changed within 1 h', dir); continue; }
    if (!open || Date.now() - at > t.openSnapshotFresh) { open = deps.cloneOpenSnapshot(); at = Date.now(); }
    if (open(dir)) { keep('a browser has it open', dir); continue; }
    let x;
    try { x = removeBrowserCopy(deps, dir, dry, out); if (!x) { keep('out of time; it waits for the next run', dir); continue; } } catch (e) { keep('it could not be removed or measured', dir); out(`could not remove browser copy ${dir}: ${e.message}; try housesitter build-sweep --dry-run`); continue; }
    bytes += x.bytes; removed.push(x);
  }
  if (removed.length) out(`${dry ? 'would remove' : 'removed'} ${removed.length} old browser cop${removed.length === 1 ? 'y' : 'ies'}: ${dry ? 'reclaimable space unknown (APFS blocks may be shared)' : `${gib(bytes)} observed disk gain (other disk activity can affect this)`}`);
  return { removed, bytes };
}

// The ten largest folders a sweep kept, and why. Measuring them all can take longer than the time there is, so the last run's come
// first, with half of it, then in turn those it kept for a reason, then those that only wait. One whose walk was cut short is `at_least` that large.
function largestKept({ deps, stayed, last, until, turn }) {
  const before = (last || []).filter((d) => stayed.has(d)), rest = { measured: [], waiting: [] }, found = [], half = Date.now() + (until - Date.now()) / 2;
  const measure = (dir, end) => {
    if (HELD.test(dir)) return;
    const stop = Math.min(end, Date.now() + 15000), bytes = deps.size(dir, { until: stop });
    if (bytes > 0) found.push({ dir, bytes, why: stayed.get(dir), ...(Date.now() > stop ? { at_least: true } : {}) });
  };
  for (const dir of before) if (Date.now() <= half) measure(dir, half);
  for (const [dir, why] of stayed) if (!before.includes(dir)) rest[/no time left to check it|out of time; it waits/.test(why) ? 'waiting' : 'measured'].push(dir);
  for (const [name, list] of Object.entries(rest)) {
    for (const dir of inTurn(list, turn.from(name))) {
      if (Date.now() > until) { turn.cut(name, dir); break; }
      measure(dir, until);
    }
    turn.done(name);
  }
  return found.sort((a, b) => b.bytes - a.bytes).slice(0, 10);
}

const whyHeld = (deps, dir) => (HELD.test(dir) ? 'it is under AgentBundles or a vault' : deps.protectedDirect(dir) ? 'launchd or Housesitter runs from it' : null);

// `sweepIdleScratch`, unless another run is at it.
function idleScratch({ t, deps, idle, folders, now, dry, late, until, turn, held, keep, out, ahead, temp = false }) {
  const work = () => sweepIdleScratch({ deps: { ...deps, idle: { ...idle, folders } }, now, quiet: t.idleAgentQuiet, dry, held, keep, out, until, late, temp, ahead, next: turn.from('scratch'), nextHollow: turn.from('hollow'), nextSize: turn.from('size') });
  const s = dry ? work() : oneAtATime(idle.lock, pidNumAlive, work);
  if (!s) { keep('another run is at it, or its lock could not be written'); out(`kept all scratch: another run is at it, or ${idle.lock} could not be written`); return { removed: [], bytes: 0, hollow: 0 }; }
  if (s.next) turn.cut('scratch', s.next);
  turn.done('scratch');
  if (temp) { turn.cut('hollow', s.nextHollow); turn.cut('size', s.nextSize); }
  return s;
}

// The folders agents and tools leave in the shared and the user's own temp folder, by the same rules as a session's scratch.
function sweepTempFolders({ t, deps, now, dry, late, until, stay, turn, ahead, out }) {
  const kept = {}, keep = (why, dir) => { kept[why] = (kept[why] || 0) + 1; if (why !== SMALL && why !== NOT_OURS) stay(dir, `temp folder: ${why}`); }, idle = deps.idle();
  const held = (dir) => (USER_TEMP_SKIP.test(path.basename(dir)) ? 'macOS or a tool keeps its own files in it' : whyHeld(deps, dir));
  const s = idleScratch({ t, deps, idle, folders: () => idle.tempFolders?.() || [], now, dry, late, until, turn, ahead, held, keep, out, temp: true });
  return { removed: s.removed, bytes: s.bytes, hollow: s.hollow, kept };
}

// The `disk_prune.idle_agents` part of a sweep: an agent that sits idle for days keeps its session running and its checkout open, so
// here a scratch folder or a build folder is judged by itself.
function sweepIdleAgents({ t, deps, now, dry, late, stageEnd, done, stay, turn, ahead, out }) {
  const kept = {}, keep = (why, dir) => { kept[why] = (kept[why] || 0) + 1; stay(dir, `idle agents: ${why}`); }, idle = deps.idle(), gone = done.map((x) => x.dir);
  const listed = (dir) => gone.some((g) => dir === g || dir.startsWith(`${g}/`));
  // Scratch first: taking a build out of a checkout in it would count as a change today.
  const s = idleScratch({ t, deps, idle, folders: () => idle.folders().filter((d) => !listed(d)), now, dry, late, until: stageEnd, turn, ahead, held: (dir) => whyHeld(deps, dir), keep: (why, dir) => keep(`scratch: ${why}`, dir), out });
  gone.push(...s.removed.map((x) => x.dir));
  const buildOutputs = (o) => deps.buildOutputs({ ...o, xcode: true }).filter((x) => !x.standalone && !listed(x.dir));
  // Xcode's output is known by what it holds, so it may go without a .gitignore line as long as nothing in it is committed.
  const ignored = (d) => deps.ignored(d) || (isXcodeOutput(d) && idle.untracked(d));
  const b = sweepBuildOutput({ t: { ...t, folderOnly: true, buildOutputQuiet: t.idleAgentQuiet }, deps: { ...deps, buildOutputs, ignored, named: (d) => { const all = idle.processes(); return !all || namedBy(d, all); }, tandemCacheTemps: null, sessionScratch: null }, dry, out, turn, keep: (_, why, dir) => keep(why, dir), isOpen: (d) => { const all = idle.processes(); return !all || namedBy(d, all) || deps.openFresh(d); }, late, stageEnd });
  return { removed: [...s.removed, ...b.removed], bytes: s.bytes + b.bytes, open: b.open, kept };
}

export function buildSweepSummary(r) {
  if (r.action === 'not-due') return `build sweep: not due (${gib(r.free)} free; last run ${r.last})`;
  const preview = r.action === 'preview', kept = Object.entries(r.kept).map(([k, v]) => `${v} (${k})`).join(', ');
  const sims = r.removed.filter((x) => x.simulator).length, images = r.removed.filter((x) => x.image).length, folders = r.removed.length - sims - images;
  const took = [(folders || !(sims + images)) && `${folders} folder(s)`, r.removed_without_files && `${r.removed_without_files} temp folder(s) with no files in them`, sims && `${sims} simulator(s)`, images && `${images} disk image(s)`].filter(Boolean).join(', ');
  let text = `build sweep (${r.why}): ${preview ? 'would free' : 'freed'} ${gib(r.freed)} from ${took}; ${gib(r.free_after)} free${kept ? `; kept ${kept}` : ''}`;
  if (r.removed.some((x) => x.browser_copy)) text += preview ? '; browser-copy reclaimable space unknown (shared allocation excluded)' : '; browser-copy bytes are observed disk gain, affected by other disk activity';
  if (preview) {
    text += '\nDry run; nothing was removed.';
    if (r.removed.some((x) => x.simulator)) text += ' Each simulator marked "would delete" goes with the apps and data in it.';
    if (images) text += ' Only the disk images and Rust builds marked "would remove" go from a Copilot session.';
    if (folders) text += ' This preview proposes removing only folders marked "would remove". Agents on this Mac may see slower builds or lose session scratch.';
    if (!r.removed.length && !r.removed_without_files) text += ' No agent on this Mac would see a change.';
    if (r.colima) text += ' Colima data stays.';
    if (r.with_idle_agents) text += ` With disk_prune.idle_agents on, it would also free ${gib(r.with_idle_agents.bytes)} from ${r.with_idle_agents.removed.length} folder(s) of idle agents${r.with_idle_agents.hollow ? `, and remove ${r.with_idle_agents.hollow} temp folder(s) with no files in them` : ''}.`;
    if (r.with_idle_simulators) text += ` With disk_prune.idle_simulators on, it would also free ${gib(r.with_idle_simulators.bytes)} from ${r.with_idle_simulators.removed.length} simulator(s).`;
    if (r.with_session_images) text += ` With disk_prune.session_images on, it would also free ${gib(r.with_session_images.bytes)} from ${r.with_session_images.removed.length} disk image(s) of finished Copilot sessions.`;
  }
  return text;
}

export function pidNumAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return true;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code !== 'ESRCH'; }
}

export function pidAlive(file) {
  let txt; try { txt = fs.readFileSync(file, 'utf8'); } catch { return false; }
  const pid = Number.parseInt(txt.trim(), 10);
  if (!(pid > 0)) return true;
  return pidNumAlive(pid);
}

// Temporary directories left in ~/.cache/tandem-engine-target when a seeding or removal process is killed mid-flight:
// e.g. `wt-20da8c6a3b.seeding-12345-1`, `wt-20da8c6a3b.gone-12345`, `.seeding-12345-1`, `.gone-12345-1`.
export const TANDEM_TMP_TARGET = /^(?:[^/]+)?\.(?:seeding|gone)-(\d+)(?:-.*)?$/;

export function tandemCacheTempsIn(cacheDir, isAlive = pidNumAlive) {
  const out = [];
  let ents; try { ents = fs.readdirSync(cacheDir, { withFileTypes: true }); } catch { return out; }
  for (const e of ents) {
    if (!e.isDirectory() || e.isSymbolicLink()) continue;
    const m = TANDEM_TMP_TARGET.exec(e.name);
    if (!m) continue;
    const pid = Number.parseInt(m[1], 10);
    out.push({ dir: path.join(cacheDir, e.name), pid, alive: isAlive(pid) });
  }
  return out;
}

// Scratch a lane leaves in its checkout: engine binaries copied per experiment (`.engine-binary/*`, tens of GiB) and `.tmp-*` / `.lane-tmp-*`
// folders. Only ever removed when git says the folder is ignored, so tracked or untracked work is never among them.
export const LANE_SCRATCH = /^(\.engine-binary|\.tmp-(?!lane-).+|\.lane-tmp-.+)$/;

// A scratch folder holding a git checkout of its own (a nested worktree or clone) is not scratch: it may hold commits, so it is
// walked for build output instead and never removed whole.
function holdsCheckout(dir, depth = 4) {
  let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return true; }
  for (const e of ents) {
    if (e.name === '.git') return true;
    if (depth > 1 && e.isDirectory() && !e.isSymbolicLink() && e.name !== 'node_modules' && holdsCheckout(path.join(dir, e.name), depth - 1)) return true;
  }
  return false;
}

// Unlike build-output walks, removing all scratch must rule out checkouts at any depth. Links aren't followed: a removal takes
// the link, never what it points at.
function sessionScratchHeld({ dir, files }) {
  try {
    if (!fs.lstatSync(dir).isDirectory()) return 'its session folder is a link'; // find and lsof don't look behind one
    for (const name of fs.readdirSync(dir)) {
      const lock = name.match(/^inuse\.(\d+)\.lock$/);
      if (/^inuse\..*\.lock$/.test(name) && !lock) return 'a session lock could not be read';
      if (lock && pidNumAlive(Number(lock[1]))) return 'a session process holds its lock';
    }
    const todo = [files], until = Date.now() + 30000;
    while (todo.length) {
      if (Date.now() >= until) return 'checkout walk ran out of time';
      const p = todo.pop();
      if (!fs.lstatSync(p).isDirectory()) return 'scratch is not a directory';
      const names = new Set();
      for (const e of fs.readdirSync(p, { withFileTypes: true })) {
        names.add(e.name);
        if (e.name === '.git') return 'it holds a git checkout';
        if (e.isDirectory()) todo.push(path.join(p, e.name));
      }
      if (['HEAD', 'objects', 'refs'].every((n) => names.has(n))) return 'it holds a bare git repository';
    }
    return null;
  } catch (e) { return `checkout and lock state could not be read: ${e.message}`; }
}

function holdsProtected(dir, depth = 4) {
  let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return true; }
  for (const e of ents) {
    if (/^(AgentBundles|vault|vm-extra\.img)$/i.test(e.name)) return true;
    if (depth > 1 && e.isDirectory() && !e.isSymbolicLink() && e.name !== 'node_modules' && holdsProtected(path.join(dir, e.name), depth - 1)) return true;
  }
  return false;
}

// A Cargo target directory that stands on its own: a real folder with a CACHEDIR.TAG and the `.rustc_info.json` Cargo keeps in every
// target, no Cargo.toml at its root and no .git inside. The tag alone proves nothing: a Python environment has one, and so has Cargo's
// own store of downloaded crates, with the same words in it.
function isStandaloneCargo(dir) {
  return Boolean(fileStat(dir, TAG) && fileStat(dir, '.rustc_info.json')) && !HELD.test(dir) && !fs.existsSync(path.join(dir, 'Cargo.toml')) && !holdsCheckout(dir);
}
// The ones directly under a folder (e.g. ~/code/tandem-*-target). `buildOutputsIn` finds them further down.
export function standaloneCargoTargetsIn(codeDir) {
  let ents; try { ents = fs.readdirSync(codeDir, { withFileTypes: true }); } catch { return []; }
  return ents.filter((e) => e.isDirectory()).map((e) => path.join(codeDir, e.name)).filter(isStandaloneCargo).map((dir) => ({ dir, checkout: null, standalone: true }));
}
// Where agents keep work besides the repositories: every folder in home except hidden ones, the ones macOS keeps for the person (looking
// there makes it ask them) and saved work; and ~/.local/state, where tools give agents a folder each.
export function agentFolders(home) {
  const skip = new Set(['Library', 'Applications', ...personal].map((n) => n.toLowerCase()));
  let ents; try { ents = fs.readdirSync(home, { withFileTypes: true }); } catch { ents = []; }
  const own = ents.filter((e) => e.isDirectory() && !e.name.startsWith('.') && !skip.has(e.name.toLowerCase())).map((e) => path.join(home, e.name));
  return [...own, path.join(home, '.local', 'state')].filter((d) => !HELD.test(d));
}
// Each app session's own `files/`, where an agent may point CARGO_TARGET_DIR (#2163). The rest of a session's folder is its history.
function sessionFiles(sessions) {
  let ents; try { ents = fs.readdirSync(sessions, { withFileTypes: true }); } catch { return []; }
  return ents.filter((e) => e.isDirectory()).map((e) => path.join(sessions, e.name, 'files')).filter((d) => { try { return fs.lstatSync(d).isDirectory(); } catch { return false; } }); // missing, or not ours to read
}

// Build output under a folder, nested checkouts included: a `target` holding Cargo's CACHEDIR.TAG beside a Cargo.toml (so
// `engine/target`), `node_modules/.cache`, a SwiftPM `.build` beside a Package.swift, and Xcode's `DerivedData`. Never descends
// into `.git`, session folders, symlinks or the folders it returns. `lane` matches what the lane stage takes instead: any
// `engine/target` or CACHEDIR.TAG `target`, and lane scratch (`LANE_SCRATCH`) that holds no checkout. `xcode` also takes Xcode's output under any other name.
// A `target` beside a Cargo.toml that is a symlink is added to `links`, when given, for `linkedBuildsIn` to judge. A
// standalone Cargo target folder in no checkout is added to `standalone`, when given. Folders whose real path is in `skip` were searched already.
export function buildOutputsIn(root, { maxDepth = 8, lane = false, until = Infinity, xcode = false, links = null, standalone = null, skip = null } = {}) {
  const found = [];
  let at = root; try { at = fs.realpathSync(root); } catch { /* the walk finds nothing */ }
  const has = (...p) => fs.existsSync(path.join(...p));
  const walk = (dir, depth, inCheckout) => {
    let ents; try { ents = Date.now() < until ? fs.readdirSync(dir, { withFileTypes: true }) : []; } catch { return; }
    inCheckout ||= ents.some((e) => e.name === '.git');
    for (const e of ents) {
      if (links && e.name === 'target' && e.isSymbolicLink() && has(dir, 'Cargo.toml')) links.push(path.join(dir, e.name));
      if (!e.isDirectory() || e.isSymbolicLink() || e.name === '.git' || e.name === 'session-state') continue;
      const p = path.join(dir, e.name);
      if (e.name === 'node_modules') { if (!lane && has(p, '.cache')) found.push(path.join(p, '.cache')); continue; }
      if (standalone && !inCheckout && isStandaloneCargo(p)) { standalone.push(p); continue; }
      if (e.name === 'target') { if (has(p, 'CACHEDIR.TAG') && (lane || has(dir, 'Cargo.toml')) || (lane && path.basename(dir) === 'engine')) found.push(p); continue; }
      if (lane ? LANE_SCRATCH.test(e.name) && !holdsCheckout(p) : (e.name === '.build' && has(dir, 'Package.swift')) || e.name === 'DerivedData' || (xcode && isXcodeOutput(p))) { found.push(p); continue; }
      if (depth < maxDepth && !skip?.has(path.join(at, path.relative(root, p)))) walk(p, depth + 1, inCheckout);
    }
  };
  walk(root, 1, Boolean(standalone && checkoutOf(path.join(root, 'x'))));
  return found;
}
// The nearest git checkout that holds a path, or null.
function checkoutOf(p) {
  let d = path.dirname(p); while (d !== '/' && !fs.existsSync(path.join(d, '.git'))) d = path.dirname(d);
  return d === '/' ? null : d;
}
// A project that keeps its Rust builds outside its checkouts can write two files into each: OWNER, the checkout it belongs to, and
// READY, that it finished. New checkouts copy the newest finished one.
const OWNER = '.tandem-checkout', READY = '.tandem-ready', LINKED_GONE = /\.housesitter\.gone-(\d+)$/;
// The tag `removeLinkedBuild` leaves. It proves no build by itself: somebody may keep their own files there next. Cargo's `.rustc_info.json` does.
const TAG = 'CACHEDIR.TAG', LEFT = 'Signature: 8a477f597d28d172789f06886806bc55\n# Left by Housesitter for the next Rust build.\n';
const isEmptied = (dir) => { try { return fs.readFileSync(path.join(dir, TAG), 'utf8') === LEFT && !fileStat(dir, '.rustc_info.json'); } catch { return false; } };
const CUT_SHORT = 'the search for other links to it ran out of time';
const fileStat = (...p) => { try { const st = fs.lstatSync(path.join(...p)); return st.isFile() ? st : null; } catch { return null; } };
const ownerOf = (dir) => { try { const p = fileStat(dir, OWNER) && fs.readFileSync(path.join(dir, OWNER), 'utf8').trim(); return p && path.isAbsolute(p) ? p : null; } catch { return null; } };
// Only a sure answer counts as gone: not a path that can't be read, nor one on a volume that isn't mounted.
function isGone(p) {
  try { fs.lstatSync(p); return false; } catch (e) { return e.code === 'ENOENT' && !(p.startsWith('/Volumes/') && !fs.existsSync(p.split('/').slice(0, 3).join('/'))); }
}
// The Rust builds that checkouts link to outside themselves: { dir, link, checkout }, and in the same folders and `parents` the builds
// whose recorded checkout is gone: { dir, owner }. `keep` says why one must stay. Only a folder of this user's holding Cargo's
// CACHEDIR.TAG and no project or checkout counts; one inside a checkout is that checkout's own. `partial`: the search for links was cut
// short, so another checkout may link to any of them, and all stay.
export function linkedBuildsIn(links, { parents = [], isAlive = pidNumAlive, partial = false } = {}) {
  const real = (p) => { try { return fs.realpathSync(p); } catch { return null; } };
  const mine = (dir) => { try { const st = fs.lstatSync(dir); return st.isDirectory() && st.uid === process.getuid(); } catch { return false; } };
  const isBuild = (dir) => mine(dir) && !HELD.test(dir) && fileStat(dir, 'CACHEDIR.TAG') && !fs.existsSync(path.join(dir, 'Cargo.toml')) && !checkoutOf(path.join(dir, 'x')) && !holdsCheckout(dir) && !isEmptied(dir);
  const byDir = new Map(), given = new Set(parents.map(real).filter(Boolean)), shared = new Set(given), out = [];
  for (const l of links) {
    const dir = real(l), at = real(path.dirname(l));
    if (!dir || !at) continue;
    if (!byDir.has(dir)) byDir.set(dir, new Map());
    byDir.get(dir).set(path.join(at, path.basename(l)), l); // one link can be found by two spellings of its path
  }
  for (const [dir, by] of byDir) {
    if (!isBuild(dir)) { if (mine(dir) && ownerOf(dir)) shared.add(path.dirname(dir)); continue; }
    shared.add(path.dirname(dir));
    const [[place, link]] = by, checkout = checkoutOf(link), owner = ownerOf(dir);
    const keep = by.size > 1 ? 'more than one link points to it' : !checkout ? 'its link is in no git checkout' : owner && !isGone(owner) && real(owner) !== checkoutOf(place) ? 'it belongs to another checkout' : null;
    out.push({ dir, link, checkout, ...(keep ? { keep } : {}) });
  }
  for (const parent of shared) {
    let names; try { names = fs.readdirSync(parent); } catch { continue; }
    let newest = null;
    for (const name of names) {
      const dir = path.join(parent, name), cut = LINKED_GONE.exec(name);
      if (cut && !given.has(parent) && mine(dir) && !isAlive(Number(cut[1]))) out.push({ dir, standalone: true }); // a removal cut short; `tandemCacheTempsIn` finds those in `parents`
      if (TANDEM_TMP_TARGET.test(name)) continue;
      const at = fileStat(dir, 'CACHEDIR.TAG') && fileStat(dir, READY)?.mtimeMs;
      if (at && (!newest || at > newest.at)) newest = { dir, at };
      const owner = !byDir.has(dir) && mine(dir) && ownerOf(dir);
      if (owner && isGone(owner) && isBuild(dir)) out.push({ dir, owner });
    }
    const kept = newest && out.find((x) => x.dir === newest.dir);
    if (kept) kept.keep ||= 'it is the newest finished build, which new checkouts copy';
  }
  if (partial) for (const x of out) if (!x.standalone) x.keep ||= CUT_SHORT;
  return out;
}
// Takes a build of `linkedBuildsIn` away whole: renamed first, so nothing copies half of it. A folder with only its owner's record and
// a tag takes its place: cargo can't build through a link to nothing (a checkout that is gone may only have moved out of sight), and
// writes its tag only into a folder it makes itself, so without this one the next build would never be cleaned.
function removeLinkedBuild({ dir, link, owner }, remove) {
  if (link ? fs.realpathSync(link) !== dir : !isGone(owner)) throw new Error('its checkout changed while it was being checked');
  const aside = `${dir}.housesitter.gone-${process.pid}`, mode = fs.statSync(dir).mode & 0o777;
  fs.renameSync(dir, aside);
  fs.mkdirSync(dir, { mode });
  fs.writeFileSync(path.join(dir, TAG), LEFT);
  if (fileStat(aside, OWNER)) fs.copyFileSync(path.join(aside, OWNER), path.join(dir, OWNER));
  remove(aside);
}
export const laneBuildOutputsIn = (runDir) => buildOutputsIn(runDir, { lane: true });

// Repositories under each root: a folder with a `.git` one or two levels down (~/Projects/<repo>, ~/orca/workspaces/<repo>/<worktree>).
export function reposUnder(roots, { bare = false, late = () => false } = {}) {
  const out = [];
  const kids = (d) => { try { return fs.readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.isSymbolicLink()).map((e) => path.join(d, e.name)); } catch { return []; } };
  const repo = (d) => fs.existsSync(path.join(d, '.git')) || (bare && ['HEAD', 'objects', 'refs'].every((n) => fs.existsSync(path.join(d, n))));
  for (const root of roots) {
    if (late()) break;
    for (const d of kids(root)) {
      if (late()) return out;
      if (repo(d)) out.push(d);
      else for (const x of kids(d)) {
        if (late()) return out;
        if (repo(x)) out.push(x);
      }
    }
  }
  return out;
}

export function packUpkeep({ repoRoots, protectedBy, pool, ...options }) {
  const held = (dir) => isOffLimits(dir, pool) || protectedBy(dir);
  return maintainPacks({ ...options, background, held, sizeOf, repos: (late) => reposUnder(repoRoots.filter((d) => !isOffLimits(d, pool)), { bare: true, late }) });
}

// The other APFS volumes of the container that holds the Data volume, beyond Data and VM, that are mounted: [{ name, used }].
// `apfs` is `diskutil apfs list -plist` as JSON; `mounted` is the set of mounted device identifiers (disk3s7).
export function siblingVolumes(apfs, mounted) {
  const out = [];
  for (const c of apfs?.Containers || []) {
    const vols = c.Volumes || [];
    if (!vols.some((v) => (v.Roles || []).includes('Data'))) continue;
    for (const v of vols) {
      if ((v.Roles || []).some((r) => r === 'Data' || r === 'VM') || !mounted.has(v.DeviceIdentifier)) continue;
      if (v.Name && Number.isFinite(v.CapacityInUse)) out.push({ name: v.Name, used: v.CapacityInUse });
    }
  }
  return out;
}

// A listed session is a candidate for losing regenerable files only when nothing runs it and no automation will wake it.
export const mayThinSession = (id, { live, running, automated }) => live.has(id) && !running.has(id) && !automated.has(id);

// Git maintenance can rewrite logs/HEAD without adding an entry. Trust only the final complete record, never a date in its message.
function reflogActivity(file) {
  let st;
  try { st = fs.statSync(file, { throwIfNoEntry: false }); } catch { return Date.now(); }
  if (!st?.isFile()) return st?.mtimeMs ?? 0;
  const lines = readTail(file, 64 * 1024);
  if (lines.at(-1) !== '') return st.mtimeMs;
  const header = lines.at(-2)?.split('\t', 1)[0];
  const entry = /^([0-9a-f]{40}|[0-9a-f]{64}) ([0-9a-f]+) [^<>]* <[^<>]*> (\d+) [+-](?:[01]\d|2[0-3])[0-5]\d$/.exec(header);
  if (!entry || entry[1].length !== entry[2].length) return st.mtimeMs;
  const ms = Number(entry[3]) * 1000;
  return Number.isSafeInteger(ms) && ms > 0 ? ms : st.mtimeMs;
}

// A linked worktree's own index, HEAD and reflog sit behind its `.git` file.
export function gitActivity(d) {
  let dir = path.join(d, '.git');
  try {
    if (fs.statSync(dir).isFile()) { const m = fs.readFileSync(dir, 'utf8').match(/^gitdir:\s*(.+)$/m); if (!m) return 0; dir = path.resolve(d, m[1].trim()); }
  } catch { return 0; }
  let newest = reflogActivity(path.join(dir, 'logs/HEAD'));
  for (const f of ['index', 'HEAD']) { try { newest = Math.max(newest, fs.statSync(path.join(dir, f)).mtimeMs); } catch { /* none */ } }
  return newest;
}

// The common git directory of the repository holding d, read from the files git keeps (a `.git` directory, or a `.git` file
// saying `gitdir:` plus the `commondir` file), so no process is started; null when d is in no repository.
export function gitCommonDir(d) {
  for (let cur = path.resolve(d); ; cur = path.dirname(cur)) {
    const g = path.join(cur, '.git');
    try {
      const st = fs.statSync(g);
      let dir = g;
      if (st.isFile()) {
        const m = fs.readFileSync(g, 'utf8').match(/^gitdir:\s*(.+)$/m); if (!m) return null;
        dir = path.resolve(cur, m[1].trim());
        try { dir = path.resolve(dir, fs.readFileSync(path.join(dir, 'commondir'), 'utf8').trim()); } catch { /* not a linked worktree */ }
      }
      return fs.realpathSync(dir);
    } catch { /* keep climbing */ }
    if (cur === path.dirname(cur)) return null;
  }
}

// Sessions that Desk's issue drains wake: every session id named in its drain config (generated or by hand).
export function drainTargets(home) {
  const ids = new Set();
  for (const f of [path.join(home, '.local', 'state', 'ouroboros-skills', 'desk', 'drains', 'config.json'), path.join(home, '.config', 'desk', 'issue-watch.json')]) {
    try { for (const m of fs.readFileSync(f, 'utf8').matchAll(/"session"\s*:\s*"([0-9a-f-]{36})"/g)) ids.add(m[1]); } catch { /* none */ }
  }
  return ids;
}

export const LSOF = ['/usr/sbin/lsof', '/usr/bin/lsof'].find((p) => fs.existsSync(p)) || 'lsof'; // macOS, Linux
// The pids that have a path open or work in it, from a fresh lsof (a folder includes what is under it); false when none. Only "found nothing" (status 1, no output) means closed; any other result counts as open.
export function realOpenFresh(p, { until = Infinity, checkedFile = false, strict = checkedFile } = {}) {
  // A Colima probe already checked the regular file with lstat. Avoid resolving aliases and keep warnings visible to the check.
  let isDir = false;
  if (!checkedFile) {
    try { p = fs.realpathSync(p); } catch { /* a missing path is judged below */ }
    try { isDir = fs.statSync(p).isDirectory(); } catch (e) { return e.code !== 'ENOENT'; }
  }
  const timeout = Math.min(120000, Math.ceil(until - Date.now()));
  if (timeout <= 0) return true;
  const r = spawnSync(LSOF, ['-nP', ...(strict ? [] : ['-w']), '-F', 'p', ...(isDir ? ['+D', p] : ['--', p])], { encoding: 'utf8', timeout, ...(strict ? { killSignal: 'SIGKILL' } : {}) });
  if (r.error || r.status === null) return true;
  const pids = [...r.stdout.matchAll(/^p(\d+)$/gm)].map((m) => Number(m[1]));
  return pids.length ? pids : r.status !== 1 || Boolean(r.stdout.trim() || String(r.stderr || '').trim());
}
const inode = (p) => String(fs.statSync(p, { bigint: true }).ino);
// One fresh lsof for all of these files, as a test for "is this one open?". It compares inodes, so a file opened under another name
// counts. Null when lsof gives no clear answer: then any of them may be open.
export function realOpenAmong(files) {
  const r = spawnSync(LSOF, ['-nP', '-w', '-F', 'pi', '--', ...files], { encoding: 'utf8', timeout: 120000, maxBuffer: 64 * 1024 * 1024 });
  if (r.error || ![0, 1].includes(r.status) || r.stderr.trim()) return null;
  const open = new Set([...r.stdout.matchAll(/^i(\d+)$/gm)].map((m) => m[1]));
  // Status 1 only says that some file on the list isn't open.
  if (!open.size && (r.status === 0 || r.stdout.trim())) return null;
  return (p) => { try { return open.has(inode(p)); } catch { return true; } };
}
// One lsof of every file open and folder worked in, as a test for "is anything under p open?": each path and every folder above it, so
// a lookup is one read. A failed or empty listing counts everything as open. With `ignoreHardLinks` (for Chromium code-sign clones,
// which hard-link the browser's main executable to /Applications), an open file with more than one link is ignored: removing one link
// leaves the running app's intact, while any file only the clone has (frameworks, helpers, plists, lockfiles) still keeps the clone.
export function realOpenSnapshot({ ignoreHardLinks = false, until = Infinity } = {}) {
  const timeout = Math.min(240000, Math.ceil(until - Date.now()));
  if (timeout <= 0) return () => true;
  const r = spawnSync(LSOF, ['-nP', '-w', '-F', 'n'], { encoding: 'utf8', timeout, maxBuffer: 512 * 1024 * 1024 }), open = new Set();
  const shared = (p) => { try { const st = fs.lstatSync(p); return st.isFile() && st.nlink > 1; } catch { return false; } };
  for (const l of r.error || r.status === null ? [] : r.stdout.split('\n')) {
    const n = l.startsWith('n/') && l.slice(1).replace(/ \(deleted\)$/, '');
    if (n && !(ignoreHardLinks && shared(n))) for (let f = n; f.length > 1 && !open.has(f); f = path.dirname(f)) open.add(f);
  }
  return (p) => { let real = p; try { real = fs.realpathSync(p); } catch { /* gone */ } return !open.size || open.has(p) || open.has(real); };
}

const realSessionProbe = {
  ps: () => sh('/bin/ps', ['-axo', 'pid=,comm='], { timeout: 60000 }),
  lsof: (pid) => sh(LSOF, ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'], { timeout: 60000 }),
  alive: pidNumAlive,
};

// This user's own temp folder ($TMPDIR unless something changed that), or null: any other answer would have the sweep judge the wrong folder.
export function realUserTmp(ask = () => sh('/usr/bin/getconf', ['DARWIN_USER_TEMP_DIR'], { timeout: 10000 })) {
  try {
    const r = ask(), dir = r.status === 0 && r.stdout.trim(), real = dir && path.isAbsolute(dir) && fs.realpathSync(dir);
    return real && /^\/private\/var\/folders\/[^/]+\/[^/]+\/T$/.test(real) ? real : null;
  } catch { return null; }
}

export function realDiskDeps({ home = os.homedir(), copilotHome = path.join(home, '.copilot'), state = stateDir(home), volume = '/System/Volumes/Data', env = process.env, extraProtected = [], colimaJobDirs = [path.join(home, 'Library', 'LaunchAgents'), '/Library/LaunchAgents', '/Library/LaunchDaemons', '/System/Library/LaunchAgents', '/System/Library/LaunchDaemons'], readColimaPlist = readColimaJob, ghPath = null, gitPath = '/usr/bin/git', gitMs = {}, keepIgnored = false, openFresh = realOpenFresh, openAmong = realOpenAmong, freeBytes = (p) => { const v = fs.statfsSync(p); return v.bavail * v.bsize; }, sessionProbe = realSessionProbe, sharedTmp = '/private/tmp', claudeTmp = `${sharedTmp}/claude-${process.getuid?.()}`, userTmp = home === os.userInfo().homedir ? realUserTmp() : null, tempRoots = home === os.userInfo().homedir ? [sharedTmp, userTmp].filter(Boolean) : [], repoRoots = ['code', 'Projects', 'orca/workspaces'].map((d) => path.join(home, d)), laneHome = path.join(home, '.lane'), laneRoots = [...(home === os.homedir() ? ['/Volumes/LaneWork/work'] : []), path.join(laneHome, 'work'), path.join(laneHome, 'work.noindex')] } = {}) {
  // A log moved aside goes back to its name, or to one beside it when a newer log took that. A .gz goes only when it holds the same text.
  const putLogBack = (aside) => {
    const [, log, tag] = aside.match(/^(.*)\.log\.(\d+-\d+)\.aside$/), ino = inode(aside), gz = `${log}.log.gz`;
    let copied = false;
    try { copied = zlib.gunzipSync(fs.readFileSync(gz)).equals(fs.readFileSync(aside)); } catch { /* none, or not ours */ }
    if (copied) fs.unlinkSync(gz);
    for (let i = 0; ; i++) {
      const name = `${log}${i ? `.${tag}` : ''}${i > 1 ? `-${i}` : ''}.log`;
      if (fs.existsSync(name) && inode(name) === ino) break; // an earlier try got this far
      if (fs.existsSync(`${name}.gz`)) continue;
      try { fs.linkSync(aside, name); break; } catch (e) { if (e.code !== 'EEXIST') throw e; }
    }
    fs.unlinkSync(aside);
  };
  const agencyLogFiles = (name) => {
    const root = path.join(home, '.local', 'agency', 'logs'), found = [];
    let dirs; try { dirs = fs.readdirSync(root, { withFileTypes: true }); } catch { return found; }
    for (const d of dirs) {
      if (!d.isDirectory()) continue;
      let ents; try { ents = fs.readdirSync(path.join(root, d.name), { withFileTypes: true }); } catch { continue; }
      for (const e of ents) {
        if (!e.isFile() || !name.test(e.name)) continue;
        const f = path.join(root, d.name, e.name);
        try { found.push({ path: f, st: fs.statSync(f) }); } catch { /* gone */ }
      }
    }
    return found;
  };
  const base = realDeps({ copilotHome, state });
  // When a build-sweep's stage has to be over (`endBy`). After it no command starts and no folder is walked further: each answers as if
  // it had timed out, which keeps the folder. `whole` commands remove something, or say how much space is free, and always run.
  let stopAt = Infinity;
  const whole = sh;
  const inTime = (cmd, args, o = {}) => {
    const left = stopAt - Date.now();
    if (left <= 0) return { status: null, signal: null, error: Object.assign(new Error('out of time'), { code: 'ETIMEDOUT' }), stdout: '', stderr: '' };
    return whole(cmd, args, left === Infinity ? o : { ...o, timeout: Math.ceil(Math.min(o.timeout ?? Infinity, left)) });
  };
  // The app lists a path under one spelling and git, lsof and the filesystem under another (~/code/copilot-worktrees is a symlink), so every comparison uses real paths.
  const canon = (p) => { try { return fs.realpathSync(p); } catch { return p; } };
  const canonSet = (paths) => { const set = new Set(); for (const p of paths) { set.add(p); set.add(canon(p)); } return { has: (x) => set.has(x) || set.has(canon(x)), size: set.size }; };
  const shepherd = shepherdDeps({ copilotHome, ledger: path.join(state, 'disk-ledger.jsonl') });
  const wt = path.join(copilotHome, 'copilot-worktrees');
  const sessions = path.join(copilotHome, 'session-state');
  const rescueRoot = path.join(home, 'AgentBundles', 'disk-rescue');
  const q = async (sql) => { try { return await base.sql(sql); } catch { return null; } };
  const readSessionRows = async () => {
    const r = await q('SELECT id, archived_at FROM sessions');
    const w = await q('SELECT session_id, archived_at FROM workspaces');
    if (!r || !w) return null;
    const run = await q('SELECT id FROM sessions WHERE is_running IS NOT 0');
    const au = await q('SELECT session_id, owner_session_id FROM session_automations');
    const workspaces = new Map();
    for (const row of w) {
      const dates = workspaces.get(row.session_id) || [];
      dates.push(row.archived_at); workspaces.set(row.session_id, dates);
    }
    const valid = (at) => at === null || (typeof at === 'string' && at.trim() !== '' && Number.isFinite(Date.parse(at)));
    const ids = new Set(r.map((x) => x.id));
    const filesArchived = new Set(r.filter((row) => {
      const dates = workspaces.get(row.id) || [];
      return valid(row.archived_at) && dates.every(valid)
        && (row.archived_at !== null || (dates.length > 0 && dates.every((at) => at !== null)));
    }).map((row) => row.id));
    return {
      archived: r.filter((x) => x.archived_at).map((x) => x.id), filesArchived,
      live: new Set(r.filter((x) => !x.archived_at).map((x) => x.id)),
      orphans: new Set(w.map((x) => x.session_id).filter((id) => id && !ids.has(id))), // a workspace whose session row is gone is odd, so its files stay
      known: new Set([...r.map((x) => x.id), ...w.map((x) => x.session_id).filter(Boolean)]),
      running: run ? new Set(run.map((x) => x.id)) : null,
      auto: au ? new Set(au.flatMap((x) => [x.session_id, x.owner_session_id].filter(Boolean))) : null,
    };
  };
  const fetched = new Map();
  let ghLookups = 0;
  // Every git runs without fsmonitor (a worktree's daemon that stops answering blocks `status` and `diff` for ever) and under a
  // timeout. A git that timed out is unknown: its directory is remembered in `hung`, its command is logged in `gitTimeouts`.
  const readMs = gitMs.read ?? DP.gitRead, removeMs = gitMs.remove ?? DP.gitRemove;
  const hung = new Set(), gitTimeouts = [];
  const runGit = (key, pre, args, o = {}) => {
    const timeout = o.timeout ?? readMs;
    const r = (args[0] === 'worktree' && args[1] === 'remove' ? whole : inTime)(gitPath, ['-c', 'core.fsmonitor=false', ...pre, ...args], { killSignal: 'SIGKILL', ...o, timeout });
    if (r.error?.code === 'ETIMEDOUT') { hung.add(key); gitTimeouts.push({ cmd: `git ${[...pre, ...args].join(' ')}`.slice(0, 200), seconds: Math.round(timeout / 1000) }); }
    return r;
  };
  const git = (d, args, o) => runGit(d, ['-C', d], args, o);
  // Whether the folders in `touched`, whose own times are all that is new in checkout d, hold nothing new or missing that Git can see.
  // A deleted file that was never added to Git looks the same as deleted packages. A change there may be older than the folder's
  // time, but then it holds the build only until that time is old.
  const nothingGitSees = (d, touched) => {
    const key = (p) => p.normalize('NFC').toLowerCase(), folders = new Set(touched.map(key)); // a Mac opens docs as Docs
    const list = (...a) => {
      const r = git(d, ['--no-optional-locks', 'ls-files', '-z', '--others', '--exclude-standard', '--directory', ...a]);
      return r.status === 0 && !r.error ? r.stdout.split('\0').filter(Boolean).map((n) => path.join(d, n).replace(/\/$/, '')) : null;
    };
    // Git says nothing of what is in its own folder, a repository inside this one or a submodule.
    for (const p of touched) for (let q = p; q !== d; q = path.dirname(q)) if (path.basename(q) === '.git' || fs.existsSync(path.join(q, '.git'))) return false;
    const changed = list('--modified'), ignored = changed && list('--ignored'); // --modified lists missing files too
    if (!ignored) return false;
    for (const p of changed) {
      let q = path.dirname(p);
      while (q !== d && !fs.existsSync(q)) q = path.dirname(q);
      if (folders.has(key(q))) return false;
    }
    return ![...changed, ...ignored].map(key).some((p) => [...folders].some((f) => f === p || f.startsWith(`${p}/`)));
  };
  const gitAt = (common, args, o) => runGit(common, ['--git-dir', common], args, o);
  const ouroOrigin = (dir, options) => {
    const r = git(dir, ['remote', 'get-url', '--all', 'origin'], options);
    return r.status === 0 && !r.error && !r.stderr && OURO_UI_ORIGIN.test(r.stdout) ? r.stdout : null;
  };
  // A conditional rewrite can disappear when the fetching checkout changes
  // branches. Remember a failed or uncertain fetch as such for the whole pass.
  const fetchOnce = (repo, timeout = 90000) => {
    const common = gitCommon(repo);
    if (!common || fetched.has(common)) return;
    const url = keepIgnored && ouroOrigin(repo);
    const r = git(repo, ['fetch', '--prune', '--quiet', 'origin'], { timeout });
    const confirmed = url && r.status === 0 && !r.error && !r.stderr && ouroOrigin(repo) === url;
    fetched.set(common, confirmed ? { repo, url } : null);
  };
  // A clean result carries the same Git settings into the final check Git does during removal.
  const cleanWithIgnored = (d, allowInstall = true) => {
    // Keep the host's ignore list without loading its command filters during status.
    const local = { PATH: '/usr/bin:/bin', HOME: home, XDG_CONFIG_HOME: env.XDG_CONFIG_HOME, GIT_NO_REPLACE_OBJECTS: '1', GIT_GRAFT_FILE: '/dev/null', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '' };
    const excludes = git(d, ['config', '-z', '--path', '--get', 'core.excludesFile'], { env: local });
    if (excludes.error || excludes.stderr || ![0, 1].includes(excludes.status)) return null;
    const ignore = excludes.status === 0 ? ['-c', `core.excludesFile=${excludes.stdout.slice(0, -1)}`] : [];
    const config = ['-c', 'core.hooksPath=/dev/null', '-c', 'advice.graftFileDeprecated=false', '--no-optional-locks', ...ignore];
    const isolated = { ...local, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
    const inspect = (...args) => git(d, [...config, ...args], { env: isolated });
    const read = (...args) => {
      const r = inspect(...args);
      return r.status === 0 && !r.error && !r.stderr ? r.stdout : null;
    };
    // Host URL rewrites can depend on the checkout. Check both the worktree
    // and the exact directory and environment used by fetch. Keep status isolated.
    const fetchOrigin = () => {
      const common = gitCommon(d);
      if (!common) return null;
      const source = fetched.get(common);
      if (source === null) return null;
      const url = ouroOrigin(d, { env: local });
      if (!url || (source && source.url !== url)) return null;
      return ouroOrigin(source?.repo ?? d) === url ? url : null;
    };
    const snapshot = () => {
      // Attributes can select a configured command even during status. Submodules have their own filters.
      const filters = inspect('config', '--name-only', '--get-regexp', '^filter\\..*\\.(clean|process)$');
      if (filters.status !== 1 || filters.error || filters.stderr) return null;
      const modes = read('ls-files', '--format=%(objectmode)');
      if (modes == null || modes.includes('160000')) return null;
      return read('status', '--porcelain', '-z', '--untracked-files=normal', '--ignored=matching');
    };
    const status = snapshot();
    if (status == null || status.includes('\ufffd') || (status && !status.endsWith('\0'))) return null;
    const names = [];
    for (const entry of status.split('\0')) {
      if (!entry) continue;
      if (!entry.startsWith('!! ')) return null;
      const name = entry.slice(3).replace(/\/$/, '');
      if (!REBUILDABLE.test(name)) names.push(name);
    }
    const checkout = () => read('rev-parse', 'HEAD', '--symbolic-full-name', 'HEAD');
    const head = checkout();
    if (!head || !/^[0-9a-f]{40,64}\n(?:HEAD|refs\/heads\/\S+)\n$/.test(head)) return null;
    if (names.length) {
      const declared = allowInstall && installChecksums(read, head.split('\n')[0], ghBin, home, fetchOrigin);
      if (!declared) return null;
      const unchanged = () => declared.unchanged() && snapshot() === status && checkout() === head;
      if (!matchesInstallOutputs(d, names, declared.files, unchanged)) return null;
    }
    return { config, env: isolated, head };
  };
  // The saved/landed proof that follows this check belongs only to this branch and commit.
  const checkedHeads = new Map();
  const dirtyWithIgnored = (dir, allowInstall = true) => {
    checkedHeads.delete(dir);
    const proof = cleanWithIgnored(dir, allowInstall);
    if (proof && allowInstall) checkedHeads.set(dir, proof.head);
    return !proof;
  };
  const ghBin = ghPath || [path.join(home, '.local', 'bin', 'gh'), '/opt/homebrew/bin/gh', '/usr/local/bin/gh'].find((p) => fs.existsSync(p)) || 'gh';
  let hygieneDeps = null;
  let loaded = false, poolPaths = null;
  let drainIds = new Set(), idleKnown = false, runningIds = new Set(), autoIds = new Set(), appPaths = null, liveIds = null, orphanIds = new Set(), openNow = null, appRows = null, idleIds = null;
  const LEAN = '.github/scripts/lean-worktree.sh';
  // Linked worktrees agents make inside a session's files/ (a worktree's .git is a file).
  const sessionWorktrees = () => {
    const r = sh('/usr/bin/find', [sessions, '-maxdepth', '5', '-name', '.git', '-type', 'f', '-print'], { timeout: 120000 });
    return String(r.stdout).split('\n').filter((l) => /\/files\//.test(l)).map((l) => path.dirname(l));
  };
  const leanScript = (d) => {
    for (const ref of ['HEAD', 'origin/HEAD', 'origin/main']) { const r = git(d, ['show', `${ref}:${LEAN}`]); if (r.status === 0 && r.stdout.trim()) return r.stdout; }
    return null;
  };
  // The session-state index (see session-index.mjs): read once per process, written when a pass changed it.
  const indexFile = path.join(state, 'session-index.json');
  let idx = null;
  const index = () => {
    if (!idx) {
      const data = readJson(indexFile);
      idx = sessionIndex({ data: data && typeof data === 'object' && !Array.isArray(data) ? data : {} });
    }
    return idx;
  };
  const saveIndex = (ids) => {
    if (!idx) return;
    if (ids) idx.prune(ids);
    if (idx.dirty()) { try { writeJson(indexFile, idx.data()); } catch { /* the next pass walks again */ } }
  };
  const nothingNewer = (d, ms) => { const r = sh('/usr/bin/find', [d, '-mtime', `-${Math.ceil(ms / 86400000)}`, '-print', '-quit'], { timeout: 300000 }); return !r.error && !r.stdout.trim(); };
  let protectedPaths = null, jobs = null;
  const commons = new Map();
  const gitCommon = (d) => { if (!commons.has(d)) commons.set(d, gitCommonDir(d)); return commons.get(d); };
  // A fetch, PR lookup or session archive can outlast the earlier proof. Git's own check skips ignored files.
  const removeClean = (repo, dir, listed) => {
    const common = gitCommon(repo);
    if (!common || gitCommonDir(dir) !== common || hung.has(dir)) return false;
    const proof = keepIgnored ? cleanWithIgnored(dir) : { config: [] };
    if (keepIgnored) {
      if (!proof || proof.head !== checkedHeads.get(dir)) return false;
      if (listed && proof.head !== `${listed.head}\n${listed.detached ? 'HEAD' : `refs/heads/${listed.branch}`}\n`) return false;
    }
    const r = gitAt(common, [...proof.config, 'worktree', 'remove', dir], { env: proof.env, timeout: removeMs });
    return r.status === 0 && !fs.existsSync(dir);
  };
  // Every git repository and worktree inside a folder: { dir, common, own } (own: its history lives here, not in another checkout; null
  // when git did not say). Null when a folder could not be read. A bare repository is found by its HEAD, objects and refs.
  // `skip` names folders not to look into: SwiftPM keeps clones of packages in its build output.
  const gitsIn = (d, skip = () => false) => {
    try { if (!fs.lstatSync(d).isDirectory()) return []; } catch { return null; }
    const found = [], stack = [d];
    while (stack.length) {
      if (Date.now() > stopAt) return null;
      const cur = stack.pop();
      if (skip(cur)) continue;
      let ents; try { ents = fs.readdirSync(cur, { withFileTypes: true }); } catch { return null; }
      const names = new Set(ents.map((e) => e.name));
      if (names.has('.git') || ['HEAD', 'objects', 'refs'].every((n) => names.has(n))) {
        const r = git(cur, ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir']), [dir, common] = r.stdout?.trim().split('\n') || [];
        found.push({ dir: cur, gitDir: dir, common, own: r.status === 0 && common ? dir === common : null });
      }
      for (const e of ents) if (e.isDirectory() && e.name !== '.git') stack.push(path.join(cur, e.name));
    }
    return found;
  };
  const untracked = (d) => { const r = git(path.dirname(d), ['ls-files', '--', path.basename(d)]); return r.status === 0 && !r.stdout; };
  // Why a session counts as running, or null. Claude Code names each session it runs in ~/.claude/sessions/<pid>.json, but not every
  // one: a `claude` process missing there protects every session of the project it works in. No answer counts as running.
  const sessionRunning = (d) => {
    const unknown = 'the running Claude sessions could not be listed', reg = path.join(home, '.claude', 'sessions'), known = new Map();
    const r = sessionProbe.ps();
    if (r.status !== 0 || !r.stdout?.trim()) return unknown;
    try { for (const f of fs.readdirSync(reg)) if (f.endsWith('.json')) { const x = JSON.parse(fs.readFileSync(path.join(reg, f), 'utf8')); known.set(Number(x.pid), x.sessionId); } } catch { return unknown; }
    for (const [, id, comm] of r.stdout.matchAll(/^ *(\d+) (.*)$/gm)) {
      if (Date.now() > stopAt) return unknown;
      const pid = Number(id);
      if (known.has(pid)) { if (known.get(pid) === path.basename(d)) return `its session is running (pid ${pid})`; continue; }
      if (path.basename(comm.trim()) !== 'claude' && !comm.includes('/claude/versions/')) continue;
      const folder = sessionProbe.lsof(pid);
      const cwd = folder.status === 0 && folder.stdout?.match(/^n(\/.*)$/m)?.[1];
      if (!cwd) {
        if (sessionProbe.alive(pid)) return `the working folder of a running Claude session is unknown (pid ${pid})`;
        continue;
      }
      if (path.basename(path.dirname(d)).startsWith(cwd.replace(/[^a-zA-Z0-9]/g, '-').slice(0, 150))) return `an unlisted Claude session is running in its project (pid ${pid})`;
    }
    return null;
  };
  // Every worktree git lists for these checkouts, one listing per repository: { dir, repo, primary, locked }; bare and missing ones left out.
  const worktreesOf = (checkouts) => {
    const seen = new Set(), out = [];
    for (const c of checkouts) {
      const common = gitCommon(c); if (!common || seen.has(common)) continue;
      seen.add(common);
      String(git(c, ['worktree', 'list', '--porcelain']).stdout).split('\n\n').filter(Boolean).forEach((b, i) => {
        const m = b.match(/^worktree (.+)$/m);
        if (m && !/^bare$/m.test(b) && fs.existsSync(m[1])) out.push({ dir: m[1], repo: c, primary: i === 0, locked: /^locked(?:\s|$)/m.test(b) });
      });
    }
    return out;
  };
  // The text of every launchd job, shell commands in it included, with home written out.
  const jobTexts = () => colimaJobDirs.flatMap((dir) => {
    let names; try { names = fs.readdirSync(dir); } catch { return []; }
    return names.filter((n) => n.endsWith('.plist')).map((n) => { try { return fs.readFileSync(path.join(dir, n), 'utf8'); } catch { return ''; } });
  }).map((text) => {
    const plain = text.replace(/&quot;|&apos;|["']/g, '').replaceAll('&amp;', '&').replace(/\$HOME\b|\$\{HOME\}|~(?=[/\s<;&])/g, () => home);
    return [plain, ...[...plain.matchAll(/<string>(\/[^<]+)<\/string>/g)].map((m) => canon(m[1]))].join('\n');
  });
  // Whether a launchd job runs from a build that stands alone. Such a build has no checkout to protect it, and nothing holds it open between
  // two runs of the job. The job may name it or a path in it, or go to a folder above it and name the rest. `alone`: one that only goes
  // to the folder it is in counts too, since a script there may run it; not home, which many jobs name.
  const jobRunsFrom = (dir, { alone = false } = {}) => {
    jobs ||= jobTexts();
    const names = (text, p, end) => { for (let i = text.indexOf(p); i >= 0; i = text.indexOf(p, i + 1)) if (end.test(text[i + p.length] ?? '\n')) return true; return false; };
    const at = /[/<\s;&|):]/, exact = /[<\s;&|):]/;
    return [...new Set([dir, canon(dir)])].some((d) => jobs.some((text) => {
      if (names(text, d, at) || (alone && path.dirname(d) !== canon(home) && path.dirname(d) !== home && names(text, path.dirname(d), exact))) return true;
      for (let up = path.dirname(d); up !== '/'; up = path.dirname(up)) if (text.includes(`${path.relative(up, d)}/`) && names(text, up, exact)) return true;
      return false;
    }));
  };
  const load_protected = () => {
    if (protectedPaths) return;
    protectedPaths = [path.join(home, 'code', 'housesitter'), ...(extraProtected || [])];
    try {
      const dir = path.join(home, 'Library', 'LaunchAgents');
      for (const f of fs.readdirSync(dir)) {
        if (!f.endsWith('.plist')) continue;
        for (const m of fs.readFileSync(path.join(dir, f), 'utf8').matchAll(/<string>(\/[^<]+)<\/string>/g)) {
          const tmp = m[1].match(/^(\/(?:private\/)?tmp\/[^/]+)/);
          if (tmp) protectedPaths.push(tmp[1], tmp[1].replace(/^\/tmp/, '/private/tmp'));
          const dd = home && m[1].startsWith(`${home}/`) ? m[1] : null;
          // The repository root a plist's path sits in.
          let cur = dd; while (cur && cur !== home && !fs.existsSync(path.join(cur, '.git'))) cur = path.dirname(cur);
          if (cur && cur !== home && fs.existsSync(cur)) protectedPaths.push(cur);
        }
      }
    } catch { /* none */ }
    protectedPaths = [...new Set(protectedPaths.flatMap((x) => [x, canon(x)]))];
  };
  const colimaRoot = path.join(home, '.colima');
  const colimaProtection = (stat, until) => colimaJobProtection({
    home, root: colimaRoot, dirs: colimaJobDirs, readJob: readColimaPlist, stat, until,
    paths: protectedPaths || extraProtected,
  });
  // Mounted APFS volumes beside Data and VM in the same container, so a volume that grows is named in the breakdown.
  const siblingsNow = () => {
    try {
      const list = sh('/usr/sbin/diskutil', ['apfs', 'list', '-plist']);
      const json = sh('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '-'], { input: list.stdout });
      const mounted = new Set([...String(sh('/sbin/mount').stdout).matchAll(/^\/dev\/(\S+) on /gm)].map((m) => m[1]));
      return siblingVolumes(JSON.parse(json.stdout), mounted);
    } catch { return []; }
  };
  return {
    now: () => Date.now(),
    endBy: (at) => { stopAt = at + DP.buildSweepGrace; },
    timeUp: () => Date.now() > stopAt,
    gitPacks(options) {
      return packUpkeep({ ...options, state, repoRoots, pool: wt, protectedBy: (dir) => this.protectedBy(dir), gitPath, openFresh });
    },
    shareFiles(options) {
      const dirs = () => [...new Set([...reposUnder(repoRoots), ...this.worktrees()])].map(gitCommonDir).filter(Boolean);
      return shareWorktreeFiles({ ...options, state, activity: gitActivity, commonDirs: dirs, held: (d) => isOffLimits(d, wt, { includePools: true }) || Boolean(this.protectedDirect(d)) });
    },
    compressSessions(options) {
      return compressIdleSessions({ ...options, state, root: sessions });
    },
    freeOnDevice(device) {
      for (const dir of [volume, ...repoRoots]) {
        const st = fs.lstatSync(dir, { throwIfNoEntry: false });
        if (st?.isDirectory() && st.dev === device) {
          const s = fs.statfsSync(dir);
          if (fs.lstatSync(dir).dev === device) return s.bavail * s.bsize;
        }
      }
      return null;
    },
    usage: () => { const r = sh('/bin/df', ['-k', volume]).stdout.trim().split('\n').pop().split(/\s+/); const size = Number(r[1]), used = Number(r[2]), free = Number(r[3]) * 1024; return { pct: Math.round((used / size) * 100), free, size: size * 1024 }; },
    // The Data volume's own consumed bytes: free space swings with builds that write and delete, this does not.
    dataUsed: () => Number(sh('/bin/df', ['-k', '/System/Volumes/Data']).stdout.trim().split('\n').pop().split(/\s+/)[2]) * 1024,
    caches: () => CACHES.map((c) => path.join(home, c)).filter((p) => fs.existsSync(p)),
    colima: {
      root: colimaRoot, volume, protection: colimaProtection, xdg: env.XDG_CONFIG_HOME !== undefined,
      custom: (env.COLIMA_HOME && env.COLIMA_HOME !== colimaRoot) || (env.LIMA_HOME && env.LIMA_HOME !== path.join(colimaRoot, '_lima')),
    },
    size: (p, o) => sizeOf(p, { until: stopAt, ...o }),
    browserSpace: (dir) => {
      const parent = path.dirname(dir), before = fs.statSync(parent), s = fs.statfsSync(parent), after = fs.statSync(parent);
      if (before.dev !== after.dev || before.ino !== after.ino) throw new Error('browser-copy parent changed');
      const copy = fs.lstatSync(dir, { throwIfNoEntry: false });
      if (copy && copy.dev !== before.dev) throw new Error('browser copy is on another volume');
      return { device: before.dev, free: s.bavail * s.bsize };
    },
    // rmSync can lose a race with a process still writing into the folder (ENOTEMPTY); retry, then let rm have a go.
    remove: (p) => {
      try { fs.rmSync(p, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch (e) {
        const r = sh('/bin/rm', ['-rf', p], { timeout: 600000 });
        if (r.status !== 0 && fs.existsSync(p)) throw e;
      }
    },
    // Build output of every lane checkout, with whether its run is live (see `pidAlive`).
    laneBuildOutputs: () => {
      const out = [];
      for (const root of laneRoots) {
        let runs; try { runs = fs.readdirSync(root, { withFileTypes: true }); } catch { continue; }
        for (const r of runs) {
          if (!r.isDirectory()) continue;
          const runDir = path.join(root, r.name), alive = pidAlive(path.join(laneHome, 'runs', r.name, 'copilot.pid'));
          for (const dir of laneBuildOutputsIn(runDir)) out.push({ run: r.name, runDir, dir, alive });
        }
      }
      return out;
    },
    // Build output (`buildOutputsIn`) in every worktree of every repository under the repo roots, wherever git says it lives,
    // and in the places agents keep checkouts git lists from nowhere here (the app's worktrees, the lane pool, temp folders),
    // each with its checkout; plus the Rust builds those checkouts link to, and standalone Cargo target folders under ~/code and
    // wherever else agents keep work (`agentFolders`, `sessionFiles`), where only those and links are looked for.
    // With `from`, the search starts at that place and goes round; `onCut` hears where the next one should start when `until` cut this one short.
    buildOutputs: ({ until = Infinity, xcode, from, onCut } = {}) => {
      const seen = new Set(), out = [], links = [], alone = [];
      const add = (x) => { const real = canon(x.dir); if (!seen.has(real)) { seen.add(real); out.push(x); } };
      const turned = from !== undefined, trees = worktreesOf(reposUnder(repoRoots, { late: () => Date.now() >= until })).map((w) => ({ dir: w.dir, tree: true })), skip = new Set(turned ? trees.map((w) => canon(w.dir)) : []);
      const code = path.join(home, 'code'), roots = [wt, path.join(copilotHome, 'code'), code, laneHome, ...laneRoots, sharedTmp].map((dir) => ({ dir, standalone: dir === code ? alone : null })), own = new Set(roots.map((r) => canon(r.dir).toLowerCase())); // searched on their own terms
      const agents = agentFolders(home).filter((dir) => !own.has(canon(dir).toLowerCase()));
      if (!checkoutOf(path.join(home, 'x'))) alone.push(...agents.filter(isStandaloneCargo)); // the search looks only inside each
      const others = [...agents, ...sessionFiles(sessions)].map((dir) => ({ dir, standalone: alone, only: true }));
      const all = [...trees, ...roots, ...others], places = turned ? inTurn(all, from, (p) => p.dir) : all;
      // The time ran out before every checkout was listed, so what comes after the place it has can't be known: it keeps that one.
      const listed = Date.now() < until;
      if (turned && !listed && from) onCut?.(from);
      for (const [i, p] of places.entries()) {
        for (const dir of buildOutputsIn(p.dir, { ...(p.tree ? {} : { maxDepth: 7 }), until, xcode: xcode && !p.only, links, standalone: p.standalone, skip })) { if (p.only) continue; const checkout = p.tree ? p.dir : checkoutOf(dir); if (checkout) add({ dir, checkout }); }
        if (p.tree) skip.add(canon(p.dir)); // searched, or in its turn
        // One too big for a search of its own must not hold up the rest.
        if (turned && Date.now() >= until) { const next = listed && places[i || 1]; if (next) onCut?.(next.dir); break; }
      }
      const partial = Date.now() >= until;
      const shared = sharedCargoTarget(home); // `trimSharedBuilds` has it
      const single = [...(checkoutOf(path.join(code, 'x')) ? [] : standaloneCargoTargetsIn(code)), ...alone.filter((dir) => canon(dir) !== shared).map((dir) => ({ dir, checkout: null, standalone: true }))], loose = new Set(single.map((s) => canon(s.dir)));
      const JOB = 'launchd or Housesitter runs from it';
      for (const b of linkedBuildsIn(links, { parents: [path.join(home, '.cache', 'tandem-engine-target')], partial })) { if (jobRunsFrom(b.dir)) b.keep ||= JOB; add(loose.has(canon(b.dir)) ? { ...b, loose: true } : b); } // before the standalone ones, which don't know who links to them; `loose` waits as long as they do
      for (const s of single) add(jobRunsFrom(s.dir, { alone: true }) ? { ...s, keep: JOB } : partial ? { ...s, keep: CUT_SHORT } : s); // a link to it may not have been found
      return out;
    },
    trimSharedBuilds: (o) => { const dir = sharedCargoTarget(home); return dir && !PROTECTED_PATH.test(dir) && !HELD.test(dir) ? { dir, ...trimSharedCargoTarget(dir, o) } : null; },
    tandemCacheTemps: () => tandemCacheTempsIn(path.join(home, '.cache', 'tandem-engine-target')),
    // Command lines of the cargo and rustc processes running now; null when ps fails.
    buildCommands: () => {
      const r = inTime('/bin/ps', ['-axww', '-o', 'command='], { timeout: 60000 });
      if (r.error || r.status !== 0) return null;
      return String(r.stdout).split('\n').filter((l) => /(^|\/)(cargo|rustc)( |$)/.test(l.split(' ')[0]) || /\/(cargo|rustc) /.test(l));
    },
    // A folder can match .gitignore and still hold files somebody committed.
    ignored: (d) => untracked(d) && git(path.dirname(d), ['check-ignore', '-q', path.basename(d)]).status === 0,
    // Checkouts of the lane pool (linked worktrees, one per run) with whether the run is live.
    laneCheckouts: () => {
      const out = [];
      for (const root of laneRoots) {
        let runs; try { runs = fs.readdirSync(root, { withFileTypes: true }); } catch { continue; }
        for (const r of runs) {
          const dir = path.join(root, r.name);
          if (!r.isDirectory()) continue;
          try { if (!fs.statSync(path.join(dir, '.git')).isFile()) continue; } catch { continue; }
          out.push({ dir, alive: pidAlive(path.join(laneHome, 'runs', r.name, 'copilot.pid')) });
        }
      }
      return out;
    },
    // A remote-tracking branch that contains HEAD, or null (a detached HEAD on a remote commit counts the same).
    pushedWhy: (d) => {
      const r = git(d, ['branch', '-r', '--contains', 'HEAD', '--format=%(refname:short)']);
      const b = r.status === 0 ? r.stdout.split('\n').map((x) => x.trim()).filter((x) => x && !x.endsWith('/HEAD'))[0] : null;
      return b ? `pushed to ${b}` : null;
    },
    volumes: siblingsNow,
    // Without the app's database nothing is known to be unused, so nothing is removed.
    appWorktrees: () => (appPaths ? { ...appPaths, known: true } : { ...canonSet([]), known: !loaded }),
    liveSessions: () => liveIds || new Set(),
    worktrees: () => {
      if (!appPaths) return [];
      const out = [];
      try { for (const r of fs.readdirSync(wt)) for (const n of fs.readdirSync(path.join(wt, r))) { const d = path.join(wt, r, n); if (fs.existsSync(path.join(d, '.git'))) out.push(d); } } catch { /* none */ }
      // Linked worktrees agents keep under ~/code (a worktree's .git is a file; a clone's is a folder, and is never listed).
      const codeRoot = path.join(home, 'code');
      const linkedHere = (d) => { try { return fs.statSync(path.join(d, '.git')).isFile(); } catch { return false; } };
      try {
        for (const a of fs.readdirSync(codeRoot)) {
          const da = path.join(codeRoot, a);
          if (!fs.statSync(da).isDirectory()) continue;
          if (linkedHere(da)) out.push(da);
          else for (const b of fs.readdirSync(da)) { const db = path.join(da, b); try { if (fs.statSync(db).isDirectory() && linkedHere(db)) out.push(db); } catch { /* gone */ } }
        }
      } catch { /* none */ }
      for (const d of sessionWorktrees()) if (!out.includes(d)) out.push(d);
      return out;
    },
    // Chromium's code-sign clones: <per-user folder>/X/<bundle id>.code_sign_clone/code_sign_clone.<random>, one folder per launch.
    // `own`: none for a home folder that isn't this account's.
    leakedClones: ({ own = false } = {}) => {
      const tmp = userTmp || (own ? null : realUserTmp());
      if (!tmp) return [];
      const out = [], x = path.join(tmp, '..', 'X');
      try {
        for (const b of fs.readdirSync(x)) {
          if (!b.endsWith('.code_sign_clone')) continue;
          for (const c of fs.readdirSync(path.join(x, b))) if (c.startsWith('code_sign_clone.')) out.push(path.join(x, b, c));
        }
      } catch { /* none */ }
      return out;
    },
    // The on-device intelligence journals (see `spotlightJournalAge`): every *.journal and *.toc under each pipeline's Journals folder.
    spotlightJournals: () => {
      const root = path.join(home, 'Library', 'Metadata', 'CoreSpotlight', 'DocumentProcessing', 'PipelineStorage');
      const out = [];
      const walk = (d, depth) => {
        let es; try { es = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
        for (const e of es) {
          const p = path.join(d, e.name);
          if (e.isDirectory()) { if (depth < 6) walk(p, depth + 1); continue; }
          if (!e.isFile() || !/\.(journal|toc)$/.test(e.name)) continue;
          try { const st = fs.lstatSync(p); out.push({ path: p, mtime: st.mtimeMs, size: st.size, ino: st.ino }); } catch { /* gone */ }
        }
      };
      let pipes; try { pipes = fs.readdirSync(root); } catch (e) { if (e.code === 'EPERM' || e.code === 'EACCES') out.denied = e.code; return out; }
      for (const x of pipes) walk(path.join(root, x, 'Journals'), 0);
      return out;
    },
    // Entries I own in /private/tmp and in the per-user temp folder (/private/var/folders/*/*/T): agents' scratch. Apple's
    // own com.apple.* entries are not ours. /private/tmp comes first; $TMPDIR entries are ordered heaviest-looking and oldest
    // first (using the lstat we already took) so large multi-entry folders reclaim before tiny dirs when a pass hits scratchBudget.
    scratch: () => {
      const me = process.getuid?.(), out = [];
      try {
        for (const n of fs.readdirSync('/private/tmp')) {
          if (/^com\.apple\./.test(n)) continue;
          const p = path.join('/private/tmp', n);
          let st; try { st = fs.lstatSync(p); } catch { continue; }
          if (st.uid === me && !st.isSymbolicLink()) out.push(p);
        }
      } catch { /* none */ }
      const u = sh('/usr/bin/getconf', ['DARWIN_USER_TEMP_DIR']).stdout.trim();
      if (u) {
        const root = fs.realpathSync(u);
        const userEntries = [];
        try {
          for (const n of fs.readdirSync(root)) {
            if (/^com\.apple\./.test(n)) continue;
            const p = path.join(root, n);
            let st; try { st = fs.lstatSync(p); } catch { continue; }
            if (st.uid !== me || st.isSymbolicLink()) continue;
            const weight = st.isDirectory() ? Math.max(0, (st.nlink || 2) - 2) * 1048576 : (st.blocks || 0) * 512;
            userEntries.push({ p, weight, mtime: st.mtimeMs });
          }
        } catch { /* none */ }
        userEntries.sort((a, b) => b.weight - a.weight || a.mtime - b.mtime);
        for (const e of userEntries) out.push(e.p);
      }
      return out;
    },
    // Loose agent work under ~/code that is not a git checkout: folders with no .git within four levels, the folder and
    // then what is in it (down to three levels), so a busy art or scratch folder still gives up its old parts.
    junk: () => {
      const root = path.join(home, 'code'), out = [];
      const plain = (d) => { const r = sh('/usr/bin/find', [d, '-maxdepth', '4', '-name', '.git', '-print', '-quit'], { timeout: 120000 }); return !r.error && !r.stdout.trim(); };
      const kids = (d) => { try { return fs.readdirSync(d).map((n) => path.join(d, n)).filter((p) => { const st = fs.lstatSync(p); return st.isDirectory() && !st.isSymbolicLink(); }); } catch { return []; } };
      const walk = (d, depth) => { if (!plain(d)) return; out.push(d); if (depth < 3) for (const k of kids(d)) walk(k, depth + 1); };
      for (const d of kids(root)) walk(d, 1);
      return out;
    },
    // Full clones (a .git folder) under ~/code and in sessions' files/: only those with nothing Git does not hold.
    clones: () => {
      const roots = [path.join(home, 'code'), ...(() => { try { return fs.readdirSync(sessions).map((i) => path.join(sessions, i, 'files')); } catch { return []; } })()];
      const out = [];
      for (const r of roots) {
        if (!fs.existsSync(r)) continue;
        const f = sh('/usr/bin/find', [r, '-maxdepth', r.startsWith(sessions) ? '4' : '2', '-name', '.git', '-type', 'd', '-prune', '-print'], { timeout: 120000 });
        for (const g of String(f.stdout).split('\n').filter(Boolean)) out.push(path.dirname(g));
      }
      return out;
    },
    // `unique`: anything here a clone would not give back (unsaved changes, a stash, a commit on no remote, a second worktree, no remote at all).
    clone: (d) => {
      const g = (...a) => git(d, a);
      const worktrees = g('worktree', 'list', '--porcelain').stdout.split('\n').filter((l) => l.startsWith('worktree ')).length;
      const unique = g('status', '--porcelain').stdout.trim() !== '' || g('stash', 'list').stdout.trim() !== '' || g('remote').stdout.trim() === '' ||
        g('log', '--oneline', '--branches', '--tags', '--not', '--remotes').stdout.trim() !== '' || worktrees !== 1 || g('rev-parse', '--git-dir').status !== 0;
      return { unique: unique || hung.has(d) };
    },
    // What launchd runs from, and the clone Housesitter itself runs from, with their own worktrees: never removed.
    protectedBy: (d) => {
      load_protected();
      const rd = canon(d);
      return protectedPaths.find((p) => d === p || d.startsWith(`${p}/`) || rd === p || rd.startsWith(`${p}/`)) || (gitCommon(d) ? protectedPaths.find((p) => gitCommon(d) === gitCommon(p)) : null) || null;
    },
    // Narrower than protectedBy: only the folder launchd or Housesitter runs from, not every worktree of its repository.
    protectedDirect: (d) => { load_protected(); const rd = canon(d); return protectedPaths.find((p) => d === p || d.startsWith(`${p}/`) || rd === p || rd.startsWith(`${p}/`)) || null; },
    // Why a session using this worktree must keep its folder: running, an automation (or owner of one), or a drain target.
    sessionPin: (d) => {
      if (!idleKnown || !appRows) return 'session state unknown';
      const rd = canon(d);
      const sids = appRows.filter((r) => r.p === d || canon(r.p) === rd).map((r) => r.sid);
      if (!sids.length || sids.some((x) => !x)) return 'no session known for it';
      for (const sid of sids) {
        if (runningIds.has(sid)) return 'session is running';
        if (autoIds.has(sid)) return 'session has an automation or coordinates others';
        if (drainIds.has(sid)) return 'session is a drain target';
      }
      return null;
    },
    // What a session using this worktree still waits for, or null.
    sessionWaits: async (d, limits = {}) => {
      if (!appRows) return 'session state unknown';
      const rd = canon(d), checks = limits.checks ?? new Map();
      for (const r of appRows) {
        if (r.p !== d && canon(r.p) !== rd) continue;
        const why = await sessionWaits(path.join(sessions, r.sid), { ...limits, checks });
        if (why) return why;
      }
      return [...checks.values()].every((current) => current()) ? null : 'its history could not be read';
    },
    archiveSessions: async (d, beforeSend) => {
      try {
        const rows = await snapshot(base);
        const rd = canon(d);
        for (const sid of appRows.filter((r) => r.p === d || canon(r.p) === rd).map((r) => r.sid)) {
          const row = rows.find((x) => x.id === sid); if (!row) continue;
          const r = await archive(shepherd, row, { keepWorktree: true, beforeSend: () => beforeSend(sid) });
          if (!r.ok) return { ok: false, error: r.error || 'the app refused' };
        }
        return { ok: true };
      } catch (e) { return { ok: false, error: e.message }; }
    },
    // True when the worktree's branch is merged into the default branch or deleted on the remote (fetched once per repository per pass).
    branchDone: (d) => {
      const common = gitCommon(d); if (!common) return false;
      fetchOnce(d);
      const g = (...a) => git(d, a);
      const br = g('symbolic-ref', '--quiet', '--short', 'HEAD').stdout.trim();
      if (br) {
        const up = g('for-each-ref', '--format=%(upstream:track)', `refs/heads/${br}`).stdout;
        if (/gone/.test(up)) return true;
      }
      const head = g('symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD').stdout.trim() || 'refs/remotes/origin/main';
      // A branch still at the default branch's tip has done no work yet; that is a new session, not a finished one.
      const done = g('rev-parse', 'HEAD').stdout.trim() !== g('rev-parse', head).stdout.trim() && g('merge-base', '--is-ancestor', 'HEAD', head).status === 0;
      return done && !hung.has(d);
    },
    linked: (d) => { try { return fs.statSync(path.join(d, '.git')).isFile(); } catch { return false; } },
    open: (p) => (openNow ||= realOpenSnapshot())(p), // one lsof per pass
    quietFor: (d, ms = DP.deadQuiet) => { const r = sh('/usr/bin/find', [d, '-mmin', `-${Math.ceil(ms / 60000)}`, '-print', '-quit'], { timeout: 300000 }); return r.error || r.status !== 0 || r.stdout.trim() ? 0 : Infinity; },
    scratchHeld: sessionScratchHeld,
    clonesIn: (dirs) => dirs.flatMap((d) => { const r = sh('/usr/bin/find', [d, '-maxdepth', '5', '-name', '.git', '-prune', '-print'], { timeout: 120000 }); return r.stdout.split('\n').filter(Boolean).map((g) => path.dirname(g)); }),
    // Listed sessions that are not running, own no automation and have had nothing change for days, with their files/ folder.
    idleSessionFiles: () => {
      if (!liveIds || !idleKnown) return [];
      const out = [];
      try {
        for (const id of fs.readdirSync(sessions)) {
          if (!mayThinSession(id, { live: liveIds, running: runningIds, automated: autoIds })) continue;
          const dir = path.join(sessions, id), files = path.join(dir, 'files');
          if (!fs.existsSync(files)) continue;
          if (!index().quiet(id, dir, DP.idleSessionQuiet, nothingNewer)) continue;
          out.push({ id, dir, files });
        }
      } catch { /* none */ }
      saveIndex();
      return out;
    },
    // Dependency and build-cache folders a package manager rebuilds; target only beside a Cargo or Maven file.
    regenIn: (root) => {
      const names = ['node_modules', '.venv', '.next', '.nuxt', '.turbo', '.parcel-cache', '.gradle', '__pycache__', '.pytest_cache', '.mypy_cache', '.tox'];
      const expr = ['(', ...names.flatMap((n, i) => (i ? ['-o', '-name', n] : ['-name', n])), ')', '-type', 'd', '-prune', '-print'];
      const f = sh('/usr/bin/find', [root, '-maxdepth', '8', ...expr], { timeout: 300000 });
      const found = String(f.stdout).split('\n').filter(Boolean);
      const t = sh('/usr/bin/find', [root, '-maxdepth', '8', '-name', 'target', '-type', 'd', '-prune', '-print'], { timeout: 300000 });
      for (const d of String(t.stdout).split('\n').filter(Boolean)) if (['Cargo.toml', 'pom.xml'].some((m) => fs.existsSync(path.join(path.dirname(d), m)))) found.push(d);
      return found.filter((d, i) => !found.some((o, j) => j !== i && d.startsWith(`${o}/`)));
    },
    // Session folders the app does not list, biggest first: the parts that are made by the session and rebuilt by no one.
    deadSessions: () => {
      if (!liveIds) return [];
      const out = [];
      try {
        for (const id of fs.readdirSync(sessions)) {
          if (liveIds.has(id) || orphanIds.has(id)) continue;
          const dir = path.join(sessions, id);
          const heavy = ['files', 'images'].map((n) => path.join(dir, n)).filter((p) => fs.existsSync(p));
          if (!heavy.length) continue;
          out.push({ id, dir, heavy, size: index().heavy(id, dir, ['files', 'images'], sizeOf) });
        }
      } catch { /* none */ }
      saveIndex();
      return out.filter((x) => x.size >= 50 * 1048576).sort((a, b) => b.size - a.size);
    },
    // Clones agents make worktrees from: ~/code/*, the desk and the CIT workspace, when their repository ships the script.
    ensureLeanHooks: () => {
      const cands = [path.join(home, 'personal-desk'), path.join(home, 'CIT-workspace')];
      try { for (const n of fs.readdirSync(path.join(home, 'code'))) cands.push(path.join(home, 'code', n)); } catch { /* none */ }
      for (const c of cands) {
        try {
          if (!fs.statSync(path.join(c, '.git')).isDirectory()) continue;
          if (git(c, ['config', '--get', 'core.hooksPath']).stdout.trim()) continue;
          if (leanScript(c) == null) continue;
          const f = path.join(c, '.git', 'hooks', 'post-checkout');
          const had = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null;
          const next = withBlock(had);
          if (next !== had) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, next, { mode: 0o755 }); fs.chmodSync(f, 0o755); }
        } catch { /* one clone's trouble is not the others' */ }
      }
    },
    // files/ of sessions nobody has touched since `cutoff` (ms since the epoch) that hold no git checkout (a checkout may hold
    // commits, so those wait for the stages that save them first) and whose run is over: an `inuse.<pid>.lock` naming a live process keeps one.
    idleSessionScratch: (cutoff) => {
      const out = [];
      let ids; try { ids = fs.readdirSync(sessions); } catch { return out; }
      for (const id of ids) {
        if (!/^[0-9a-f-]{36}$/.test(id)) continue;
        const dir = path.join(sessions, id), files = path.join(dir, 'files');
        try {
          if (fs.statSync(dir).mtimeMs > cutoff || !fs.statSync(files).isDirectory()) continue;
          if (fs.readdirSync(dir).some((f) => { const m = f.match(/^inuse\.(\d+)\.lock$/); if (!m) return false; try { process.kill(Number(m[1]), 0); return true; } catch (e) { return e.code === 'EPERM'; } })) continue;
        } catch { continue; }
        if (holdsCheckout(files)) continue;
        out.push({ id, dir, files });
      }
      return out;
    },
    // Whole session folders untouched since `cutoff`: the folder, its events, files/ and session.db all older, no live `inuse` pid, no checkout inside.
    // Each comes with when it last changed and the working folder its workspace.yaml names.
    oldSessions: (cutoff) => {
      const out = [];
      let ids; try { ids = fs.readdirSync(sessions); } catch { return out; }
      for (const id of ids) {
        if (!/^[0-9a-f-]{36}$/.test(id)) continue;
        const dir = path.join(sessions, id);
        // The folder's own mtime is not used: something sweeps every session folder now and then (an entry added and
        // removed), which would keep every folder young. A session at work writes its events, so its entries are what count.
        let changedAt = 0, cwd = '';
        try {
          const names = fs.readdirSync(dir);
          if (!names.length) changedAt = fs.statSync(dir).mtimeMs;
          if (changedAt > cutoff) continue;
          if (names.some((f) => { const m = f.match(/^inuse\.(\d+)\.lock$/); return Boolean(m && pidNumAlive(Number(m[1]))); })) continue;
          let newer = false;
          for (const f of names) { let m; try { m = fs.statSync(path.join(dir, f)).mtimeMs; } catch { newer = true; break; } if (m > cutoff) { newer = true; break; } changedAt = Math.max(changedAt, m); }
          if (newer) continue;
          try { cwd = (fs.readFileSync(path.join(dir, 'workspace.yaml'), 'utf8').match(/^cwd:\s*["']?([^"'\n]*)/m)?.[1] || '').trim(); } catch { /* no working folder known */ }
        } catch { continue; }
        if (holdsCheckout(dir) || holdsProtected(dir)) continue;
        out.push({ id, dir, changedAt, cwd });
      }
      return out;
    },
    // An archived session's files/ folder, when it has one: the only part of it the retention rule removes.
    archivedScratch: (id) => {
      if (!/^[0-9a-f-]{36}$/.test(id)) return null;
      const dir = path.join(sessions, id), files = path.join(dir, 'files');
      try { return fs.statSync(files).isDirectory() ? { id, dir, files } : null; } catch { return null; }
    },
    // Files in gh's HTTP response cache (~/.cache/gh/<00..ff>/...) last changed before `cutoff` (ms since the epoch).
    // *.log files one level under ~/.local/agency/logs/<session>/ last changed before `cutoff`.
    agencyLogs: (cutoff) => agencyLogFiles(/\.log$/).filter(({ st }) => st.mtimeMs < cutoff && st.size > 0).map(({ path: f, st }) => ({ path: f, size: st.blocks * 512 })),
    // What a killed pass left beside a log: a half-made copy goes, and a log it had moved aside goes back. The name says when and by
    // which process it was made; one from before `cutoff` is left over even when a process has that number.
    tidyLogs: (cutoff) => {
      const running = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code !== 'ESRCH'; } };
      for (const { path: f } of agencyLogFiles(/\.log\.(gz\.\d+-\d+\.tmp|\d+-\d+\.aside)$/)) {
        const [, at, pid] = f.match(/\.(\d+)-(\d+)\.(?:tmp|aside)$/).map(Number);
        if (at >= cutoff && running(pid)) continue;
        try { if (f.endsWith('.tmp')) fs.unlinkSync(f); else putLogBack(f); } catch { /* next pass */ }
      }
    },
    // Gzip each log next to itself, check the copy reads back byte for byte, keep mode and mtime, then drop the original. One lsof is
    // shared by all of them before they are read, and one by each round of swaps. Returns a Map from path to { saved } (bytes),
    // { error }, or { waiting } for a log left to the next pass; with `unanswered` when lsof couldn't say what is open.
    gzipLogs: (files, { dry = false, stop = () => false } = {}) => {
      const same = (x, y) => x.ino === y.ino && x.size === y.size && x.mtimeMs === y.mtimeMs;
      const result = new Map(), OPEN = 'a process has it open', round = [], tag = `${Date.now()}-${process.pid}`;
      let unanswered = false, roomAtStart = 0;
      const attempt = (f, fn) => { try { fn(); } catch (e) { result.set(f, { error: e.message }); } };
      const pending = () => files.filter((f) => !result.has(f));
      const drop = (p) => { try { fs.unlinkSync(p); } catch { /* gone */ } };
      // lsof gives no clear answer about a list with a file that has just been deleted, so it is asked again without that file.
      const ask = (paths) => {
        for (let i = 0; i < 3; i++) {
          const there = paths.filter((p) => fs.existsSync(p));
          if (!there.length) return () => true;
          const isOpen = openAmong(there);
          if (isOpen || there.every((p) => fs.existsSync(p))) return isOpen;
        }
        return null;
      };
      // Each log is moved aside before lsof is asked. From then on nobody can open it by its name, so whoever could still write to it
      // is on that list, and whoever wrote and left has changed its size or mtime.
      const swap = () => {
        const moved = [];
        for (const { f, tmp, st } of round) {
          if (!result.has(f)) attempt(f, () => {
            const aside = `${f}.${tag}.aside`;
            if (!same(st, fs.statSync(f))) throw new Error('it changed while compressing');
            fs.renameSync(f, aside);
            moved.push({ f, tmp, aside, st });
          });
        }
        const isOpen = moved.length ? ask(moved.map((m) => m.aside)) : () => true;
        unanswered ||= !isOpen;
        for (const { f, tmp, aside, st } of moved) attempt(f, () => {
          const gz = `${f}.gz`;
          try {
            if (!isOpen) { putLogBack(aside); return; }
            const now = fs.statSync(aside);
            if (isOpen(aside)) throw new Error(OPEN);
            if (!same(st, now)) throw new Error('it changed while installing the copy');
            fs.linkSync(tmp, gz); // fails if a .gz appeared meanwhile: nothing is overwritten
          } catch (e) { if (fs.existsSync(aside)) putLogBack(aside); throw e; }
          fs.unlinkSync(aside);
          result.set(f, { saved: Math.max(0, st.blocks * 512 - fs.statSync(gz).blocks * 512) });
        });
        for (const { tmp } of round.splice(0)) drop(tmp);
      };

      for (const f of files) attempt(f, () => { fs.statSync(f); if (fs.existsSync(`${f}.gz`)) throw new Error('a .gz already exists'); });
      const before = pending().length ? ask(pending()) : () => true;
      unanswered = !before;
      if (before) for (const f of pending()) if (before(f)) result.set(f, { error: OPEN });
      if (dry && before) for (const f of pending()) result.set(f, {});
      try {
        for (const f of unanswered ? [] : pending()) {
          if (stop() || unanswered) break;
          attempt(f, () => {
            const tmp = `${f}.gz.${tag}.tmp`, st = fs.statSync(f), data = fs.readFileSync(f);
            if (!st.isFile() || data.length !== st.size) throw new Error('it changed while reading');
            const packed = zlib.gzipSync(data);
            if (round.length && freeBytes(path.dirname(f)) - packed.length < Math.min(DP.agencyLogSpare, roomAtStart / 2)) swap();
            if (unanswered) return;
            const room = freeBytes(path.dirname(f));
            if (room - packed.length < 1048576) throw new Error('there is no room for its copy');
            if (!round.length) roomAtStart = room;
            round.push({ f, tmp, st });
            try {
              fs.writeFileSync(tmp, packed, { mode: st.mode & 0o777, flag: 'wx', flush: true });
              if (!zlib.gunzipSync(fs.readFileSync(tmp)).equals(data)) throw new Error('the compressed copy did not read back identically');
              fs.utimesSync(tmp, st.atime, st.mtime);
            } catch (e) { drop(tmp); throw e; }
          });
        }
        swap();
      } finally { for (const { tmp } of round) drop(tmp); }
      for (const f of pending()) result.set(f, { waiting: true, unanswered });
      return result;
    },
    openFresh: (p, o) => openFresh(p, { until: stopAt, ...o }),
    openSnapshot: () => realOpenSnapshot({ until: stopAt }),
    cloneOpenSnapshot: () => realOpenSnapshot({ ignoreHardLinks: true, until: stopAt }),
    ghCacheOld: (cutoff) => {
      const root = path.join(home, '.cache', 'gh'), out = [];
      const walk = (d) => {
        let ents; try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
        for (const e of ents) {
          const f = path.join(d, e.name);
          if (e.isDirectory()) walk(f);
          else if (e.isFile()) { try { const st = fs.statSync(f); if (st.mtimeMs < cutoff) out.push({ path: f, size: st.blocks * 512 }); } catch { /* gone */ } }
        }
      };
      walk(root);
      return out;
    },
    idleSessions: () => idleIds || new Set(),
    // Linked worktrees of unarchived app sessions that are still whole; the script is the repository's own, from the
    // worktree or else from the default branch, so the patterns have one source.
    thinnable: () => {
      if (!appRows) return [];
      const owned = sessionWorktrees().map((d) => ({ dir: d, session: path.relative(sessions, d).split(path.sep)[0] }));
      return [...appRows.filter((r) => fs.existsSync(r.p)).map((r) => ({ dir: r.p, session: r.sid })), ...owned].filter((w, i, all) => all.findIndex((x) => x.dir === w.dir) === i).filter((w) => {
        try { if (!fs.statSync(path.join(w.dir, '.git')).isFile()) return false; } catch { return false; }
        return git(w.dir, ['config', '--get', 'core.sparseCheckout']).stdout.trim() !== 'true' && !hung.has(w.dir) && leanScript(w.dir) != null;
      });
    },
    thin: (d) => { const text = leanScript(d); if (text == null) return false; const r = sh('/bin/bash', ['-s'], { input: text, cwd: d, timeout: 600000, env: { ...process.env, COPILOT_WORKSPACE_PATH: d, COPILOT_ROOT_PATH: '' } }); return r.status === 0; },
    // One row per pass: when, what it did and how long each phase took, so a slow pass names its slow phase.
    passLog: (row) => {
      try {
        fs.mkdirSync(state, { recursive: true });
        const f = path.join(state, 'disk-prune-passes.jsonl');
        fs.appendFileSync(f, `${JSON.stringify(row)}\n`);
        if (fs.statSync(f).size > 262144) fs.writeFileSync(f, fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).slice(-500).join('\n') + '\n');
      } catch { /* a courtesy */ }
    },
    // Every removal of a worktree is written down whatever --quiet says: in the state folder, and beside the repository's git data
    // (housesitter-removed.log) where a lane that lost its working tree looks to learn why and where its unsaved work went.
    removalLog: (r) => {
      const line = `${JSON.stringify(r)}\n`;
      try { fs.mkdirSync(state, { recursive: true }); fs.appendFileSync(path.join(state, 'disk-prune-removals.jsonl'), line); } catch { /* a courtesy */ }
      try { const c = gitCommonDir(r.dir); if (c) fs.appendFileSync(path.join(c, 'housesitter-removed.log'), line); } catch { /* a courtesy */ }
    },
    ledger: (row) => { try { fs.mkdirSync(state, { recursive: true }); fs.appendFileSync(path.join(state, 'disk-ledger.jsonl'), `${JSON.stringify(row)}\n`); } catch { /* a courtesy */ } },
    // Where the bytes are, daily: each root, and the biggest session folders, with growth since the last measurement.
    breakdown: (prev, budget = Infinity) => {
      const roots = { sessions, worktrees: wt, code: path.join(home, 'code'), caches: path.join(home, 'Library', 'Caches'), trash: path.join(home, '.Trash'), rescue: rescueRoot };
      // The walk has a budget: on a loaded Mac one du of ~/code took over an hour and held the pass. A root it didn't finish is
      // named in `unmeasured` and left out, so it isn't read as a root that emptied.
      const until = Date.now() + budget, stalled = [], unmeasured = [], measurementReasons = [], measurementReasonNames = new Map();
      const addMeasurementReason = (name, reason) => {
        if (!measurementReasonNames.has(name)) measurementReasonNames.set(name, new Set());
        const reasons = measurementReasonNames.get(name);
        if (reasons.has(reason)) return;
        reasons.add(reason);
        measurementReasons.push({ name, reason });
      };
      const readDu = (p, cap) => {
        const timeout = Math.min(cap, until - Date.now());
        if (timeout < 1000) return null; // Not attempted, so it didn't stall.
        // As in measureFolders, yield CPU but don't let taskpolicy hold the read past its deadline.
        const r = sh('/usr/bin/nice', ['-n', '10', '/usr/bin/du', '-sk', p], { timeout, killSignal: 'SIGKILL' });
        const bytes = Number(/^(\d+)\s/.exec(r.stdout)?.[1]) * 1024;
        if (r.error || r.signal || !Number.isSafeInteger(bytes))
          return { bytes: null, reason: r.error?.code === 'ETIMEDOUT' ? 'timed_out' : r.error || r.signal || r.status == null || r.status === 0 ? 'unknown' : 'unreadable' };
        return { bytes, complete: r.status === 0, ...(r.status === 0 ? {} : { reason: 'unreadable' }) };
      };
      const duOrNull = (p, name) => {
        const r = readDu(p, 3600000);
        if (!r?.complete) addMeasurementReason(name, r?.reason ?? 'skipped');
        return r?.complete ? r.bytes : null;
      };
      // One stalled child must not hide its siblings. Give it a minute next time, whatever held it up.
      const cachesBytes = (dir) => {
        let names;
        try { names = fs.readdirSync(dir); } catch { addMeasurementReason('caches', 'unreadable'); return null; }
        let total = 0, measured = 0;
        const causes = new Set();
        for (const n of names) {
          const name = `Caches/${n}`;
          const r = readDu(path.join(dir, n), prev?.stalled?.includes(name) ? 60000 : 600000);
          if (!r) { unmeasured.push(name); addMeasurementReason(name, 'skipped'); causes.add('skipped'); continue; }
          if (r.bytes == null) { stalled.push(name); addMeasurementReason(name, r.reason); causes.add(r.reason); continue; }
          if (!r.complete) { unmeasured.push(name); addMeasurementReason(name, 'unreadable'); } // du printed only the part it could read.
          total += r.bytes;
          measured++;
        }
        if (names.length && !measured) {
          for (const cause of causes) addMeasurementReason('caches', cause);
          return null;
        }
        return total;
      };
      // The rest of the disk, by top-level child, so a fall that is not agent storage still has a name: ~/Library/Metadata (Spotlight),
      // every other ~/Library child, the rest of ~/.copilot and of home. The folders macOS asks the user's leave to read are left out.
      for (const [p, n] of kids(path.join(home, 'Library'), ['Caches'])) roots[`Library/${n}`] = p;
      for (const [p, n] of kids(copilotHome, [path.basename(sessions), path.basename(wt)])) roots[`.copilot/${n}`] = p;
      const claimed = ['Library', 'code', '.copilot', '.Trash', ...personal, path.relative(home, rescueRoot).split('/')[0]];
      for (const [p, n] of kids(home, claimed)) roots[`~/${n}`] = p;
      // The session folders are measured through the index, so only a folder that changed is walked; their root is their sum.
      const ses = {};
      let ids, sessionsComplete = true;
      try { ids = fs.readdirSync(sessions); } catch (e) { sessionsComplete = e.code === 'ENOENT'; }
      if (ids) {
        for (const id of ids) {
          const bytes = index().size(id, path.join(sessions, id), (p) => duOrNull(p, 'sessions'));
          if (bytes == null) sessionsComplete = false;
          else ses[id] = bytes;
        }
        saveIndex(new Set(ids));
      }
      const sessionBytes = sessionsComplete ? Object.values(ses).reduce((a, b) => a + b, 0) : null;
      const sizes = {};
      for (const [k, p] of Object.entries(roots)) {
        const v = k === 'sessions' ? sessionBytes : !fs.existsSync(p) ? 0 : k === 'caches' ? cachesBytes(p) : duOrNull(p, k);
        if (v == null) {
          unmeasured.push(k);
          if (!measurementReasonNames.has(k)) addMeasurementReason(k, 'unreadable');
        } else sizes[k] = v;
      }
      // Swap lives in its own APFS volume: what the kernel says is used, and what that volume has consumed.
      const m = /used = ([\d.]+)([MG])/.exec(String(sh('/usr/sbin/sysctl', ['-n', 'vm.swapusage']).stdout));
      if (m) sizes['swap used'] = Math.round(Number(m[1]) * (m[2] === 'G' ? GIB : 1048576));
      const vm = Number(String(sh('/bin/df', ['-k', '/System/Volumes/VM']).stdout).trim().split('\n').pop().split(/\s+/)[2]);
      if (Number.isFinite(vm)) sizes['swap VM volume'] = vm * 1024;
      for (const v of siblingsNow()) sizes[`volume ${v.name}`] = v.used;
      // A partial cache sum is useful in state, but it can't tell us what grew or shrank.
      const partialCaches = (b) => b?.stalled?.length || b?.unmeasured?.some((name) => name.startsWith('Caches/'));
      const list = [];
      for (const [name, size] of Object.entries(sizes)) {
        if (name === 'caches' && partialCaches({ stalled, unmeasured })) continue;
        const before = name === 'caches' && partialCaches(prev) ? undefined : prev?.roots?.[name];
        list.push({ name, size, grew: before == null ? 0 : size - before });
      }
      const largest = Object.entries(ses).sort((a, b) => b[1] - a[1]);
      const limit = 50;
      // Only a complete list proves a missing session is new.
      const allListed = prev?.sessionSizes && Object.keys(prev.sessionSizes).length < limit && !prev.unmeasured?.includes('sessions');
      for (const [id, size] of largest.slice(0, 8)) {
        const before = prev?.sessionSizes?.[id] ?? (allListed ? 0 : undefined);
        list.push({ name: `session ${id.slice(0, 8)}`, size, grew: before == null ? 0 : size - before });
      }
      const sessionSizes = Object.fromEntries(largest.slice(0, limit));
      return { roots: sizes, sessionSizes, ...(stalled.length ? { stalled } : {}), ...(unmeasured.length ? { unmeasured } : {}), ...(measurementReasons.length ? { measurementReasons } : {}), top: list.sort((a, b) => (b.grew > 0 ? b.grew : 0) - (a.grew > 0 ? a.grew : 0) || b.size - a.size) };
    },
    // True when nothing in d changed for `ms`: in-process lstat/readdir walk (no subprocess per folder), failing closed on any unreadable entry.
    // With `byGit`, d is a checkout, and a folder's own new time doesn't count when Git sees nothing new or missing in it.
    quietSince: (d, ms, { byGit = false } = {}) => {
      const cutoff = Date.now() - ms, touched = [];
      let st; try { st = fs.lstatSync(d); } catch { return false; }
      const counts = (p, x) => x.mtimeMs >= cutoff && !(byGit && x.isDirectory() && touched.push(p));
      if (counts(d, st) || gitActivity(d) >= cutoff) return false;
      if (!st.isDirectory()) return true;
      const stack = [d];
      while (stack.length) {
        const cur = stack.pop();
        let ents; try { ents = fs.readdirSync(cur, { withFileTypes: true }); } catch { return false; }
        for (const e of ents) {
          if (Date.now() > stopAt) return false;
          const p = path.join(cur, e.name);
          let est; try { est = fs.lstatSync(p); } catch { return false; }
          if (counts(p, est)) return false;
          if (est.isDirectory()) stack.push(p);
        }
      }
      return !touched.length || nothingGitSees(d, touched);
    },
    // The folder's own modification time: a clone is created whole and never touched, so its age is its folder's.
    mtimeOf: (d) => { try { return fs.statSync(d).mtimeMs; } catch { return Date.now(); } },
    changedAt: (d, days = 1) => {
      const rec = inTime('/usr/bin/find', [d, '-mtime', `-${days}`, '-print', '-quit'], { timeout: 300000 });
      if (rec.error || rec.stdout.trim()) return Date.now();
      const c = Number(git(d, ['log', '-1', '--format=%ct']).stdout.trim());
      if (hung.has(d)) return Date.now();
      try { return Math.max(fs.statSync(d).mtimeMs, gitActivity(d), (Number.isFinite(c) ? c : 0) * 1000); } catch { return Date.now(); }
    },
    git: (d, { allowInstall = true } = {}) => {
      const dirty = keepIgnored ? dirtyWithIgnored(d, allowInstall) : git(d, ['status', '--porcelain']).stdout.trim() !== '';
      const unpushed = git(d, ['log', '--oneline', 'HEAD', '--not', '--remotes']).stdout.trim() !== '';
      return { dirty, unpushed, unknown: hung.has(d) };
    },
    // A git that did not answer throws: a bundle made from half an answer would be a lost-work bundle.
    rescue: (d) => {
      const dir = path.join(rescueRoot, `${path.relative(home, d).replace(/\//g, '__')}-${Date.now()}`);
      fs.mkdirSync(dir, { recursive: true });
      const patch = git(d, ['diff', 'HEAD']).stdout;
      const files = git(d, ['ls-files', '--others', '--exclude-standard', '-z']).stdout;
      if (hung.has(d)) throw new Error('git did not answer');
      fs.writeFileSync(path.join(dir, 'diff.patch'), patch);
      if (files) sh('/usr/bin/tar', ['-cf', path.join(dir, 'untracked.tar'), '-C', d, '--null', '-T', '-'], { input: files });
      git(d, ['bundle', 'create', path.join(dir, 'repo.bundle'), 'HEAD', '--not', '--remotes']);
      if (hung.has(d)) throw new Error('git did not answer');
      return dir;
    },
    // Linked worktrees of every repository agents work in (~/code/*, ~/.copilot/repos/*, the desk, the CIT workspace),
    // never the primary clone, locked worktrees, Tandem's keepers, prewarms, releases, or (unless opted in via
    // `pruneWorktreePools`) tandem-wt.noindex and ~/.copilot/copilot-worktrees.
    landedWorktrees: ({ pruneWorktreePools = false } = {}) => {
      const cands = [path.join(home, 'personal-desk'), path.join(home, 'CIT-workspace')];
      for (const dir of [path.join(home, 'code'), path.join(copilotHome, 'repos')]) {
        try { for (const n of fs.readdirSync(dir)) cands.push(path.join(dir, n)); } catch { /* none */ }
      }
      const clones = cands.filter((c) => { try { return fs.statSync(path.join(c, '.git')).isDirectory(); } catch { return false; } });
      return worktreesOf(clones).filter((w) => !w.primary && !w.locked && !isOffLimits(w.dir, wt, { includePools: Boolean(pruneWorktreePools) })).map(({ dir, repo }) => ({ dir, repo }));
    },
    // True when every git checkout inside a scratch folder is clean (nothing uncommitted, nothing untracked that is not ignored) and
    // pushed (HEAD on a remote; for a repository of its own, also every local branch, no stash, and no worktree of it elsewhere);
    // otherwise why it is kept.
    scratchSaved: (d, skip) => {
      const gits = gitsIn(d, skip);
      if (!gits) return 'its git checkouts could not be listed';
      for (const { dir: c, own } of gits) {
        const bad = 'a git checkout in it could not be read', ask = (...a) => { const r = git(c, ['--no-optional-locks', ...a]); return r.status !== 0 || hung.has(c) ? null : r.stdout.trim(); };
        if (own == null) return bad;
        const work = checkoutWork(ask, own, d);
        if (work.why) return work.why;
        if (work.unknown) return bad;
      }
      return true;
    },
    // Scratch folders of Claude Code sessions: <claudeTmp>/<project>/<session id>.
    sessionScratch: () => {
      const dirs = (d) => { try { return fs.readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => path.join(d, e.name)); } catch { return []; } };
      return dirs(claudeTmp).flatMap(dirs).filter((d) => /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(path.basename(d)));
    },
    // This user's simulators; null when simctl did not answer, or the record of the ones macOS made itself could not be read. No simulator folder means none, and nothing is run: on a Mac without
    // developer tools xcrun asks the person to install them.
    simulators: {
      list: () => {
        const root = path.join(home, 'Library', 'Developer', 'CoreSimulator', 'Devices');
        if (!fs.existsSync(root)) return [];
        const r = inTime('/usr/bin/xcrun', ['simctl', 'list', '-j', 'devices', 'devicetypes'], { timeout: 120000 });
        // DefaultDevices names, by runtime and device type, each simulator macOS made itself.
        const own = inTime('/usr/bin/plutil', ['-extract', 'DefaultDevices', 'xml1', '-o', '-', path.join(root, 'device_set.plist')], { timeout: 60000 });
        if (own.error || own.status !== 0) return null;
        const record = (udid) => { try { return fs.statSync(path.join(root, udid, 'device.plist')).mtimeMs; } catch { return NaN; } }; // no date: it stays
        try {
          const { devices, devicetypes } = JSON.parse(r.stdout), types = new Map(devicetypes.map((x) => [x.identifier, x.name]));
          return Object.values(devices).flat().map((d) => {
            const dir = path.join(root, d.udid);
            // Its record also changes when it is made, renamed, started or stopped.
            return { udid: d.udid, dir, name: d.name, type: types.get(d.deviceTypeIdentifier), own: own.stdout.includes(d.udid), state: d.state, used: Math.max(Date.parse(d.lastUsedAt) || 0, record(d.udid)), bytes: (d.dataPathSize || 0) + (d.logPathSize || 0) };
          });
        } catch { return null; }
      },
      remove: (udid) => sh('/usr/bin/xcrun', ['simctl', 'delete', udid], { timeout: 300000 }).status === 0,
    },
    // The disk images in Copilot sessions' files folders, for `sweepSessionImages`. macOS can attach an image through a process of its own
    // that lsof can't show, so hdiutil is asked too: `attached` is the text that names them, null when it didn't answer.
    sessionImages: {
      list: (until) => (fs.existsSync(sessions) ? sessionImages(canon(sessions), until) : []),
      attached: () => {
        if (process.platform !== 'darwin') return '';
        const r = inTime('/usr/bin/hdiutil', ['info', '-plist'], { timeout: 60000 });
        return r.error || r.status !== 0 || !r.stdout.includes('</plist>') ? null : r.stdout.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
      },
      openFresh: (p, o) => realOpenFresh(p, { until: stopAt, ...o }), remove: (f) => fs.unlinkSync(f),
    },
    // What `sweepIdleScratch` asks: every folder in a session's scratchpad and in the temp folders, and the git and process questions about one.
    idle() {
      const dirs = (d) => { try { return fs.readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => path.join(d, e.name)); } catch { return []; } };
      return {
        // A scratchpad that is a link leads out of the session, so it is left alone.
        folders: () => this.sessionScratch().map((d) => path.join(canon(d), 'scratchpad')).filter((d) => fs.lstatSync(d, { throwIfNoEntry: false })?.isDirectory()).flatMap(dirs),
        // This user's folders in the temp folders. Claude Code's own has its sessions in it, and those have their own rules.
        // Either can hold hundreds of thousands, too many to ask who owns each before one is judged: the sweep leaves another user's alone when
        // it comes to it. One with a sweep's own ending is asked about here, since that one is finished without another look.
        tempFolders: () => tempRoots.flatMap((root) => dirs(root).filter((d) => d !== claudeTmp && (![ASIDE, EMPTYING].some((x) => d.endsWith(x)) || fs.lstatSync(d, { throwIfNoEntry: false })?.uid === process.getuid()))),
        saved: (d, skip) => this.scratchSaved(d, skip), gitsIn, git, gitAt, untracked, rescueRoot, lock: path.join(state, 'idle-agents.lock'),
        // Every running process's command line and working folder; null when either could not be listed.
        processes: () => {
          const ps = inTime('/bin/ps', ['-axww', '-o', 'pid=,command='], { timeout: 60000 }), cwd = inTime(LSOF, ['-nP', '-w', '-a', '-d', 'cwd', '-F', 'pn'], { timeout: 60000 });
          if (ps.error || ps.status !== 0 || cwd.error || !cwd.stdout) return null;
          const at = new Map([...cwd.stdout.matchAll(/^p(\d+)\n(?:f.*\n)?n(\/.*)$/gm)].map((m) => [m[1], m[2]]));
          return ps.stdout.split('\n').map((l) => l.match(/^\s*(\d+)\s(.*)$/)).filter(Boolean).map((m) => ({ command: m[2], cwd: at.get(m[1]) }));
        },
        // A file marked unchangeable would stop the removal half way.
        // True too when it can't be looked through by `until`.
        locked: (d, until = Infinity) => {
          if (process.platform !== 'darwin') return false;
          const r = inTime('/usr/bin/find', [d, '-flags', '+uchg,uappnd,schg,sappnd', '-print', '-quit'], { timeout: Math.max(1, Math.min(120000, Math.ceil(until - Date.now()))) });
          return Boolean(r.error || r.status !== 0 || r.stdout);
        },
      };
    },
    // Why a session's scratch stays, or null: the session (its transcript too) must be quiet and ended, and its git work saved.
    sessionKeep(d, ms) {
      const log = path.join(home, '.claude', 'projects', path.basename(path.dirname(d)), path.basename(d)), h = `${ms / 3600000} h`;
      if (!fs.existsSync(`${log}.jsonl`)) return 'its transcript could not be found';
      if ([`${log}.jsonl`, log].some((p) => fs.existsSync(p) && !this.quietSince(p, ms))) return `its transcript changed within ${h}`;
      if (!this.quietSince(d, ms)) return `it changed within ${h}`;
      const saved = sessionRunning(d) || this.scratchSaved(d);
      return saved === true ? null : saved;
    },
    // Asked again whether the session runs, last thing before removal. A worktree of a repository elsewhere goes through git, which refuses a locked or changed one.
    removeSession(d) {
      const why = sessionRunning(d), gits = gitsIn(d);
      if (why || !gits) throw new Error(why || 'its git checkouts could not be listed');
      for (const g of gits.filter((x) => !x.own && !`${canon(x.common)}/`.startsWith(`${canon(d)}/`)).sort((a, b) => b.dir.length - a.dir.length)) {
        if (gitAt(g.common, ['worktree', 'remove', g.dir], { timeout: removeMs }).status !== 0) throw new Error('git would not remove a worktree in it');
      }
      this.remove(d);
    },
    dirty: (d) => {
      if (keepIgnored) return dirtyWithIgnored(d);
      const r = git(d, ['status', '--porcelain']);
      return r.status !== 0 || r.stdout.trim() !== '';
    },
    // True when a git on this worktree timed out this pass: what it said is unknown, so the worktree is kept.
    gitHung: (d) => hung.has(d),
    // Every git that timed out this pass, for the pass row.
    gitTimeouts: () => gitTimeouts.slice(),
    // How the worktree's work landed, or null: HEAD is in origin's default branch; every path the branch changed has the
    // default branch's content (a squash merge); or its branch's PR, at this very commit, is merged (the one call that costs quota).
    landedWhy: (d) => {
      const g = (...a) => git(d, a);
      const common = gitCommon(d); if (!common) return null;
      fetchOnce(d, readMs);
      let ref = g('symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD').stdout.trim();
      if (!ref) ref = ['refs/remotes/origin/main', 'refs/remotes/origin/master'].find((c) => g('rev-parse', '--verify', '--quiet', c).status === 0);
      if (!ref) return null;
      const short = ref.replace(/^refs\/remotes\//, '');
      if (g('merge-base', '--is-ancestor', 'HEAD', ref).status === 0) return `in ${short}`;
      const mb = g('merge-base', ref, 'HEAD').stdout.trim();
      if (mb) {
        // git diff takes no pathspec file, so the paths that still differ from the default branch are intersected with the branch's own.
        const mine = g('diff', '--name-only', '-z', '--no-renames', mb, 'HEAD').stdout.split('\0').filter(Boolean);
        if (mine.length) {
          const diff = g('diff', '--name-only', '-z', '--no-renames', ref, 'HEAD');
          if (diff.status === 0) { const differ = new Set(diff.stdout.split('\0')); if (!mine.some((n) => differ.has(n))) return `every changed path matches ${short}`; }
        }
      }
      const branch = g('symbolic-ref', '--quiet', '--short', 'HEAD').stdout.trim();
      if (!branch || ghLookups >= DP.ghLookups) return null;
      ghLookups += 1;
      const head = g('rev-parse', 'HEAD').stdout.trim();
      const r = sh(ghBin, ['pr', 'list', '--head', branch, '--state', 'all', '--json', 'number,state,headRefOid', '--limit', '10'], { cwd: d, timeout: 30000 });
      if (r.status !== 0) return null;
      try {
        const prs = JSON.parse(r.stdout);
        if (!Array.isArray(prs) || prs.some((x) => x.state === 'OPEN')) return null;
        const pr = prs.find((x) => (!x.state || x.state === 'MERGED') && (x.headRefOid === head || (x.headRefOid && g('merge-base', '--is-ancestor', head, x.headRefOid).status === 0)));
        return pr ? `PR #${pr.number} merged` : null;
      } catch { return null; }
    },
    // `git worktree remove` without --force: git itself refuses a worktree with changes or a lock.
    removeLanded: (d) => {
      if (!removeClean(d, d)) return false;
      gitAt(gitCommon(d), ['worktree', 'prune']);
      return true;
    },
    removeWorktree: (d) => {
      if (keepIgnored) return removeClean(d, d);
      const common = git(d, ['rev-parse', '--git-common-dir']).stdout.trim();
      if (!common) return;
      const g = path.resolve(d, common);
      gitAt(g, ['worktree', 'remove', '--force', d], { timeout: removeMs });
      gitAt(g, ['worktree', 'prune']);
    },
    histories: () => {
      if (!liveIds) return [];
      const out = [];
      try {
        for (const id of fs.readdirSync(sessions)) {
          const file = path.join(sessions, id, 'events.jsonl');
          try { const s = fs.statSync(file); out.push({ id, file, size: s.size, mtime: s.mtimeMs }); } catch { /* none */ }
        }
      } catch { /* none */ }
      return out.sort((a, b) => b.size - a.size);
    },
    // An events.jsonl with no .gz beside it: the only history compressHistory would take.
    historyToCompress: (id) => {
      const file = path.join(sessions, id, 'events.jsonl');
      return fs.existsSync(file) && !fs.existsSync(`${file}.gz`);
    },
    // Shepherd's compressHistory: the one compress path, and the one ledger row (in this same disk-ledger.jsonl).
    compress: (id, o) => compressHistory(shepherd, id, o),
    // The app's sessions: archived ones, live ones, and every id it lists. null when the database cannot be read.
    sessionRows: readSessionRows,
    tell: realTell({ state, home }),
    readState: () => readJson(path.join(state, 'disk-prune.json'), {}),
    writeState: (o) => writeJson(path.join(state, 'disk-prune.json'), o),
    readSweep: () => readJson(path.join(state, 'build-sweep.json'), {}),
    // Whole or not at all: a full disk must not cost it its place.
    writeSweep: (o) => { const f = path.join(state, 'build-sweep.json'); writeJson(`${f}.new`, o); fs.renameSync(`${f}.new`, f); },
    sweepLog: (row) => { const dir = path.join(home, 'Library', 'Logs', 'housesitter'); fs.mkdirSync(dir, { recursive: true }); fs.appendFileSync(path.join(dir, 'build-sweep.jsonl'), `${JSON.stringify(row)}\n`); },
    // Reads the app's database once per pass; the pass calls this first.
    inReusablePool: (d) => {
      const underWt = d.startsWith(`${wt}/`) || canon(d).startsWith(`${canon(wt)}/`);
      if (!underWt || !loaded) return false;
      return poolPaths == null ? null : poolPaths.has(d);
    },
    load: async () => {
      loaded = true;
      openNow = null; protectedPaths = null; jobs = null; ghLookups = 0; fetched.clear(); commons.clear(); hung.clear(); gitTimeouts.length = 0;
      const w = await q('SELECT w.path AS p FROM worktrees w JOIN workspaces k ON k.worktree_id = w.id WHERE k.archived_at IS NULL');
      const pool = await q('SELECT path FROM reusable_worktree_pool');
      const s = await readSessionRows();
      const wr = await q('SELECT w.path AS p, k.session_id AS sid FROM worktrees w JOIN workspaces k ON k.worktree_id = w.id WHERE k.archived_at IS NULL AND k.session_id IS NOT NULL');
      appRows = wr || null;
      // Unknown means not safe: with either read failing, no session counts as idle.
      runningIds = s?.running || new Set();
      autoIds = s?.auto || new Set();
      idleKnown = Boolean(s?.running && s.auto);
      drainIds = drainTargets(home);
      try { idleIds = new Set((await snapshot(base)).filter((x) => x.state === 'idle').map((x) => x.id)); } catch { idleIds = null; }
      appPaths = w ? canonSet(w.map((r) => r.p)) : null;
      poolPaths = pool ? canonSet(pool.map((r) => r.path).filter(Boolean)) : null;
      liveIds = s?.live || null;
      orphanIds = s?.orphans || new Set();
    },
    // The worktree-hygiene stage's deps (worktree-hygiene.mjs), sharing this pass's git, lsof snapshot and fetches. The CLI sets
    // them as `hygiene`; a pass without `hygiene` skips the stage.
    hygieneDeps() {
      if (hygieneDeps) return hygieneDeps;
      let appRowsNow = null;
      const archiveSession = async (id, beforeSend) => {
        try {
          appRowsNow ||= await snapshot(base);
          const row = appRowsNow.find((r) => r.id === id);
          if (!row) return { ok: false, error: 'the app does not list it' };
          const r = await archive(shepherd, row, { keepWorktree: true, beforeSend });
          return r.ok ? { ok: true } : { ok: false, error: r.error || 'the app refused' };
        } catch (e) { return { ok: false, error: e.message }; }
      };
      return (hygieneDeps = realHygieneDeps({
        home, copilotHome, state, git, hung, gitCommon, fetch: fetchOnce, ghBin, canon, q, remove: removeClean, archiveSession, drains: () => drainTargets(home), size: sizeOf,
        open: (p) => this.open(p), reopen: () => { openNow = null; }, quietSince: (d, ms) => this.quietSince(d, ms), dirty: (d) => this.dirty(d), protectedDirect: (d) => this.protectedDirect(d), removalLog: (r) => this.removalLog(r),
      }));
    },
  };
}
