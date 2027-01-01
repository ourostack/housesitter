import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { atomicState } from './calendar-jobs.mjs';

const PROTOCOL = 'housesitter-prompt/1', RETRY = 5 * 60000, RETRY_AT_MOST = 60 * 60000;
const HOUR = 60 * 60000, DAY = 24 * HOUR;
// An ordinary notice goes again only after a known failure or a reported timeout. An interrupted send stays held.
const heldInformation = (e) => e?.informationalAttemptedAt !== undefined && !['informational-failed', 'informational-timed-out'].includes(e.outcome);
// A timed-out notice may have arrived, so its repeats spread out. They never stop: it may be the only word of this prompt.
const retryAfter = (e) => (e?.outcome === 'informational-timed-out' ? Math.min(RETRY_AT_MOST, RETRY * 2 ** (e.informationalTimeouts - 1)) : RETRY);
const possiblyReported = (e) => e && (e.status === 'accepted' || e.outcome === 'accepted' || e.acceptedAt !== undefined
  || e.neverSent === false || heldInformation(e) || e.outcome === 'unconfirmed' || e.outcome === 'informational-timed-out');
const require = createRequire(import.meta.url);
const sqlite = () => {
  const emitWarning = process.emitWarning;
  // Node 22 warns synchronously at import, not at use. Keep this internal mutex
  // quiet without filtering any other warning or changing observation ordering.
  process.emitWarning = function (...args) {
    if (args[0] === 'SQLite is an experimental feature and might change at any time' && args[1] === 'ExperimentalWarning') return;
    return emitWarning.apply(this, args);
  };
  try { return require('node:sqlite'); }
  finally { process.emitWarning = emitWarning; }
};
// The ordinary notice usually reaches a turn that may not look at the screen, so the prompt is seen only if that turn asks somebody.
export const PASS_ON = 'Before this turn ends, pass this on to a session or person allowed to look at that Mac, and ask them to look: name the Mac, the kind of prompt and since when it has been open. Then reply in one line with who has it, or that you could not reach anybody.';
const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const identifier = (v) => typeof v === 'string' && /^[a-zA-Z0-9_.:-]{1,128}$/.test(v);
const learnedFields = ['notice', 'known', 'said_at', 'read_at', 'tried_at'];
const learningOf = (w) => Object.fromEntries(learnedFields.filter((k) => w[k] !== undefined).map((k) => [k, w[k]]));
const learnedTimes = ['said_at', 'read_at', 'tried_at'];
// The caller or the ledger may have looked last. The later time wins, or each look would restart the wait before the next read.
// A read that worked ends the wait that an earlier failed one began.
const newestLearning = (current, saved) => {
  const [older, newer] = Date.parse(current.said_at) > Date.parse(saved.said_at) ? [saved, current] : [current, saved];
  const learning = { ...learningOf(older), ...learningOf(newer) };
  for (const k of learnedTimes) if (Date.parse(current[k]) > Date.parse(saved[k])) learning[k] = current[k];
  if (Date.parse(learning.read_at) <= Date.parse(learning.said_at)) delete learning.read_at;
  return learning;
};
// What was learned of a window after `at`. An earlier one may have had the same number.
const learnedSince = (w, at) => {
  const learning = learningOf(w), later = (k) => Date.parse(w[k]) > at;
  for (const k of learnedTimes) if (!later(k)) delete learning[k];
  if (!later('said_at')) { delete learning.notice; delete learning.known; }
  return learning;
};
const validIdentity = (value) => {
  try {
    const decoded = JSON.parse(value);
    return Array.isArray(decoded) && decoded.length === 3 && identifier(decoded[2])
      && (decoded[0] === 'cause' ? identifier(decoded[1]) : decoded[0] === 'window'
        && typeof decoded[1] === 'string' && decoded[1].length > 0 && decoded[1].length <= 256 && !/[\p{Cc}\p{Cs}]/u.test(decoded[1]));
  } catch { return false; }
};
const read = (file, absent) => {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return absent; throw new Error(`Cannot read ${path.basename(file)}; prompt delivery is held`); }
};

// Detection supplies membership and recovery. Window type, words and age cannot identify a shared cause.
export function readPromptCauses(state) {
  const observation = read(path.join(state, 'prompt-causes.json'), { causes: [] });
  if (!observation || !Array.isArray(observation.causes) || observation.causes.length > 256 || observation.causes.some((c) =>
    !c || !identifier(c.key) || !identifier(c.episode) || !['active', 'unknown', 'recovered'].includes(c.status)
    || !Array.isArray(c.windows) || c.windows.length > 256 || c.windows.some((w) => !w || typeof w.owner !== 'string'
      || /[\p{Cc}\p{Cs}]/u.test(w.owner) || !Number.isSafeInteger(w.id) || w.id <= 0)
    || (c.inboundKey !== undefined && !identifier(c.inboundKey)))
    || new Set(observation.causes.map((c) => `${c.key}|${c.episode}`)).size !== observation.causes.length
    || new Set(observation.causes.filter((c) => c.inboundKey !== undefined).map((c) => c.inboundKey)).size !== observation.causes.filter((c) => c.inboundKey !== undefined).length) {
    throw new Error('Invalid prompt-causes.json; prompt delivery is held');
  }
  return observation.causes;
}

export function readPromptLoginSession({ run = spawnSync } = {}) {
  try {
    const uid = process.getuid();
    const ownedConsole = () => {
      const console = fs.statSync('/dev/console', { bigint: true });
      if (!Number.isSafeInteger(uid) || uid <= 0 || !console.isCharacterDevice() || console.uid !== BigInt(uid)) throw new Error('No owned console login');
    };
    ownedConsole();
    const options = { encoding: 'utf8', timeout: 120000, killSignal: 'SIGKILL', maxBuffer: 256 * 1024, shell: false, windowsHide: true, env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } };
    // loginwindow's real user remains root; pgrep selects its effective user.
    const found = run('/usr/bin/pgrep', ['-x', '-u', String(uid), 'loginwindow'], options);
    if (found.status !== 0 || found.error || found.signal || !/^[1-9]\d*$/.test(found.stdout.trim())) throw new Error('Own login process is unavailable or ambiguous');
    const pid = found.stdout.trim();
    const ps = run('/bin/ps', ['-ww', '-p', pid, '-o', 'pid=,uid=,lstart=,comm='], options);
    if (ps.status !== 0 || ps.error || ps.signal) throw new Error('Login process observation unavailable');
    const windows = ps.stdout.split('\n').filter((line) => /\s\/System\/Library\/CoreServices\/loginwindow\.app\/Contents\/MacOS\/loginwindow\s*$/.test(line));
    const match = windows.length === 1 && /^\s*([1-9]\d*)\s+(\d+)\s+((?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+\//.exec(windows[0]);
    if (!match || match[1] !== pid || Number(match[2]) !== uid) throw new Error('Own login process is unavailable or ambiguous');
    const boot = run('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'], options);
    if (boot.status !== 0 || boot.error || boot.signal || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(boot.stdout.trim())) throw new Error('Boot identity unavailable');
    ownedConsole();
    return digest(['loginwindow', uid, match[1], match[3].replace(/\s+/g, ' '), boot.stdout.trim().toLowerCase()]);
  } catch (e) {
    throw new Error('Prompt delivery is held: the current console login could not be observed; retry after login', { cause: e });
  }
}

export function promptDelivery({ state, now = Date.now(), observedAt = now, observedLogin, causes = readPromptCauses(state), loginSession = readPromptLoginSession, clock = () => now }) {
  const file = path.join(state, 'prompt-delivery.json');
  const currentLogin = () => typeof loginSession === 'function' ? loginSession() : loginSession;
  const locked = (work) => {
    fs.mkdirSync(state, { recursive: true, mode: 0o700 });
    let transaction;
    try {
      const mutex = path.join(state, 'prompt-delivery.txn.db');
      fs.closeSync(fs.openSync(mutex, 'a', 0o600));
      const { DatabaseSync } = sqlite();
      transaction = new DatabaseSync(mutex);
      // Only an OS-owned reservation: the atomic JSON record remains authoritative.
      // No database writes or journal; process death releases it without deleting any file.
      transaction.exec('PRAGMA busy_timeout = 3000; BEGIN IMMEDIATE');
    } catch (e) {
      transaction?.close();
      throw new Error('Prompt delivery ledger is held: its transaction could not be reserved; retry after an active writer ends or repair the state storage', { cause: e });
    }
    try {
      const ledger = read(file, { episodes: [] });
      if (!ledger || !Array.isArray(ledger.episodes) || ledger.episodes.some((e) =>
        !e || typeof e.identity !== 'string' || !validIdentity(e.identity) || !identifier(e.inboundKey) || !['pending', 'accepted', 'recovered'].includes(e.status)
        || (e.repeatKey !== undefined && !identifier(e.repeatKey))
        || (e.informationalAttemptedAt !== undefined && !Number.isFinite(e.informationalAttemptedAt))
        || ((e.informationalTimeouts !== undefined || e.outcome === 'informational-timed-out')
          && (!Number.isSafeInteger(e.informationalTimeouts) || e.informationalTimeouts < 1)))
        || new Set(ledger.episodes.map((e) => e.identity)).size !== ledger.episodes.length
        || new Set(ledger.episodes.map((e) => e.inboundKey)).size !== ledger.episodes.length
        || (ledger.loginSession !== undefined && !identifier(ledger.loginSession))) {
        throw new Error('Invalid prompt-delivery.json; prompt delivery is held');
      }
      ledger.sightings ??= [];
      if (!Array.isArray(ledger.sightings) || ledger.sightings.some((s) => !s || typeof s.key !== 'string'
        || !identifier(s.generation) || typeof s.up !== 'boolean' || !Number.isFinite(s.seenAt)
        || (s.downAt !== undefined && !Number.isFinite(s.downAt))
        || (s.learning !== undefined && (!s.learning || !Number.isFinite(s.learning.updatedAt)
          || Object.keys(s.learning).some((k) => k !== 'updatedAt' && !learnedFields.includes(k))
          || ['notice', 'known'].some((k) => s.learning[k] !== undefined && typeof s.learning[k] !== 'boolean')
          || learnedTimes.some((k) => s.learning[k] !== undefined && !Number.isFinite(Date.parse(s.learning[k])))))
        || (s.cause && (!identifier(s.cause.key) || !identifier(s.cause.episode)
          || (s.cause.inboundKey !== undefined && !identifier(s.cause.inboundKey)))))) {
        throw new Error('Invalid prompt sightings; prompt delivery is held');
      }
      ledger.routes ??= [];
      if (!Array.isArray(ledger.routes) || ledger.routes.some((r) => !r || !identifier(r.inboundKey) || typeof r.fingerprint !== 'string' || !/^[0-9a-f]{64}$/.test(r.fingerprint))
        || new Set(ledger.routes.map((r) => r.inboundKey)).size !== ledger.routes.length) {
        throw new Error('Invalid prompt route commitments; prompt delivery is held');
      }
      ledger.causeKeys ??= [];
      if (!Array.isArray(ledger.causeKeys) || ledger.causeKeys.some((c) => !c || !identifier(c.key) || !identifier(c.episode) || !identifier(c.inboundKey))
        || new Set(ledger.causeKeys.map((c) => JSON.stringify([c.key, c.episode]))).size !== ledger.causeKeys.length
        || new Set(ledger.causeKeys.map((c) => c.inboundKey)).size !== ledger.causeKeys.length) {
        throw new Error('Invalid prompt cause key commitments; prompt delivery is held');
      }
      ledger.repeatSightings ??= [];
      ledger.repeats ??= [];
      if (!Array.isArray(ledger.repeatSightings) || ledger.repeatSightings.some((s) => !s
        || typeof s.key !== 'string' || typeof s.owner !== 'string' || !identifier(s.generation)
        || !Number.isFinite(s.at) || !Number.isFinite(s.seenAt) || typeof s.up !== 'boolean'
        || (s.attributed !== undefined && typeof s.attributed !== 'boolean'))
        || !Array.isArray(ledger.repeats) || ledger.repeats.some((r) => !r || typeof r.owner !== 'string'
          || !identifier(r.inboundKey) || !Number.isFinite(r.lastSeenAt) || !Number.isFinite(r.firstAt)
          || !Number.isSafeInteger(r.count) || r.count < 3 || !Number.isSafeInteger(r.unreported) || r.unreported < 0
          || (r.unreported === 0 && r.outcome !== 'retired')
          || (r.attemptedAt !== undefined && !Number.isFinite(r.attemptedAt))
          || (r.possiblySent !== undefined && typeof r.possiblySent !== 'boolean')
          || (r.informationalAttemptedAt !== undefined && !Number.isFinite(r.informationalAttemptedAt))
          || (r.informationalTimeouts !== undefined && (!Number.isSafeInteger(r.informationalTimeouts) || r.informationalTimeouts < 1)))
        || new Set(ledger.repeats.map((r) => r.owner)).size !== ledger.repeats.length) {
        throw new Error('Invalid prompt repeat observations; prompt delivery is held');
      }
      const before = JSON.stringify(ledger), result = work(ledger);
      if (before !== JSON.stringify(ledger)) atomicState(file, ledger);
      return result;
    } finally { transaction.close(); }
  };
  const identity = (w, ledger, learn = true) => {
    const matches = learn ? causes.filter((c) => c.status !== 'recovered' && c.windows.some((m) => `${m.owner} ${m.id}` === w.key)) : [];
    if (matches.length > 1) throw new Error('Ambiguous prompt cause membership; prompt delivery is held');
    const sighting = ledger.sightings.find((s) => s.key === w.key && s.up);
    let cause = matches[0] ?? sighting?.cause;
    if (learn && cause && causes.some((c) => c.key === cause.key && c.episode === cause.episode && c.status === 'recovered')) cause = null;
    if (learn && cause) {
      const observed = causes.find((c) => c.key === cause.key && c.episode === cause.episode);
      const prior = sighting?.cause;
      const established = ledger.causeKeys.find((c) => c.key === cause.key && c.episode === cause.episode);
      const retained = established?.inboundKey ?? (prior?.key === cause.key && prior.episode === cause.episode ? prior.inboundKey : undefined);
      const supplied = observed?.inboundKey ?? cause.inboundKey;
      if (retained !== undefined && supplied !== undefined && retained !== supplied) throw new Error('Prompt cause admission key changed within an episode; delivery is held');
      cause = { ...cause, inboundKey: retained ?? supplied };
      if (!established && cause.inboundKey !== undefined) {
        if (ledger.causeKeys.some((c) => c.inboundKey === cause.inboundKey)) throw new Error('Prompt cause admission key is reused by another episode; delivery is held');
        ledger.causeKeys.push({ key: cause.key, episode: cause.episode, inboundKey: cause.inboundKey });
      }
    }
    if (learn && sighting) {
      if (cause) sighting.cause = { key: cause.key, episode: cause.episode, ...(cause.inboundKey !== undefined ? { inboundKey: cause.inboundKey } : {}) };
      else delete sighting.cause;
    }
    return cause ? JSON.stringify(['cause', cause.key, cause.episode])
      : sighting ? JSON.stringify(['window', w.key, sighting.generation]) : null;
  };
  const sameSelection = (ledger, selection) => selection.loginSession === ledger.loginSession
    && selection.sightings.every((selected) => ledger.sightings.some((s) => s.key === selected.key && s.generation === selected.generation && s.up))
    && selection.windows.every((w) => identity(w, ledger, false) === selection.identity);
  const currentSelection = (ledger, selection, session) => session === selection.loginSession && sameSelection(ledger, selection);
  return {
    remember(selection, windows) { return locked((ledger) => {
      if (!sameSelection(ledger, selection)) return;
      for (const w of windows) {
        const selected = selection.sightings.find((s) => s.key === w.key);
        const sighting = ledger.sightings.find((s) => s.key === selected?.key && s.generation === selected.generation && s.up);
        const learning = learningOf(w);
        if (sighting && now > (sighting.learning?.updatedAt ?? -Infinity)
          && JSON.stringify(learning) !== JSON.stringify(learningOf(sighting.learning ?? {}))) sighting.learning = { ...learning, updatedAt: now };
      }
    }); },
    // `refused` hears why when waiting cannot help this key, so that its caller need not hold what is queued behind it.
    commitRoute(inboundKey, fingerprint, promptGuard, refused = () => {}) {
      const guard = promptGuard?.();
      return locked((ledger) => {
      if (!identifier(inboundKey) || typeof fingerprint !== 'string' || !/^[0-9a-f]{64}$/.test(fingerprint)) throw new Error('Invalid prompt route commitment; prompt delivery is held');
      if (guard && guard(ledger) !== true) return false;
      const episode = ledger.episodes.find((e) => e.inboundKey === inboundKey), route = ledger.routes.find((r) => r.inboundKey === inboundKey);
      if (ledger.repeats.some((r) => r.inboundKey === inboundKey && r.informationalAttemptedAt !== undefined)) { refused('settled'); return false; }
      if (episode?.informationalAttemptedAt !== undefined || episode?.status === 'recovered') { refused('settled'); return false; }
      if (episode?.repeatKey) { refused('heldAlone'); return false; }
      if (route && route.fingerprint !== fingerprint) { refused('heldAlone'); return false; }
      if (!route) ledger.routes.push({ inboundKey, fingerprint });
      return true; // A route commitment is not an admission receipt.
    }); },
    groups(windows) {
      const session = currentLogin();
      const now = clock();
      return locked((ledger) => {
      if (!Number.isFinite(observedAt)) throw new Error('Unknown prompt observation time; prompt delivery is held');
      if (observedAt < (ledger.observedAt ?? 0)) return [];
      if (!identifier(session)) throw new Error('Unknown prompt login session; prompt delivery is held');
      if (observedLogin !== undefined && session !== observedLogin) return [];
      const changedLogin = ledger.loginSession !== undefined && ledger.loginSession !== session;
      if (changedLogin && observedAt <= (ledger.observedAt ?? 0)) return [];
      if (changedLogin) for (const s of ledger.sightings) { s.up = false; s.downAt = observedAt; delete s.cause; delete s.learning; }
      if (changedLogin) ledger.repeatSightings = [];
      ledger.loginSession = session;
      ledger.observedAt = observedAt;
      const groups = new Map(), present = new Set(windows.map((w) => w.key));
      for (const s of ledger.sightings) if (!present.has(s.key) && observedAt > s.seenAt && s.up) { s.up = false; s.downAt = observedAt; delete s.learning; }
      for (const w of windows) {
        let sighting = ledger.sightings.find((s) => s.key === w.key);
        if (!sighting) { sighting = { key: w.key, generation: digest(['window', session, w.key]), up: true, seenAt: observedAt }; ledger.sightings.push(sighting); }
        else if (observedAt > sighting.seenAt) {
          if (!sighting.up) { sighting.generation = digest(changedLogin ? ['window', session, w.key] : ['window', session, w.key, sighting.downAt ?? sighting.seenAt]); delete sighting.cause; delete sighting.learning; }
          sighting.up = true; sighting.seenAt = observedAt;
        }
      }
      for (const r of ledger.repeatSightings) r.up = ledger.sightings.some((s) => s.key === r.key && s.generation === r.generation && s.up);
      for (const w of windows) {
        const s = ledger.sightings.find((s) => s.key === w.key && s.up);
        if (!s) continue;
        let r = ledger.repeatSightings.find((r) => r.key === s.key && r.generation === s.generation);
        if (!r) {
          r = { key: s.key, generation: s.generation, owner: w.owner, at: observedAt, seenAt: observedAt, up: true };
          ledger.repeatSightings.push(r);
        } else { r.seenAt = Math.max(r.seenAt, observedAt); r.up = true; }
      }
      ledger.repeatSightings = ledger.repeatSightings.filter((r) => r.up || observedAt - r.at <= HOUR);
      for (const w of windows) {
        const next = identity(w, ledger), sighting = ledger.sightings.find((s) => s.key === w.key && s.up);
        const repeatSighting = sighting && ledger.repeatSightings.find((r) => r.key === sighting.key && r.generation === sighting.generation);
        if (repeatSighting && sighting.cause) repeatSighting.attributed = true;
        const prior = sighting && JSON.stringify(['window', w.key, sighting.generation]);
        if (next === prior) continue;
        const seen = ledger.episodes.find((e) => e.identity === prior && e.status !== 'recovered');
        let released = false;
        if (seen?.repeatKey) {
          const repeat = ledger.repeats.find((r) => r.inboundKey === seen.repeatKey);
          if (repeat && repeat.neverSent === true && !repeat.possiblySent && ['blocked', 'informational-failed'].includes(repeat.outcome)) {
            delete seen.repeatKey;
            released = true;
            repeat.unreported -= 1;
            if (!repeat.unreported) repeat.outcome = 'retired';
          } else if (seen.status !== 'accepted' && !heldInformation(seen)) continue;
        }
        if (ledger.episodes.some((e) => e.identity === next)) {
          if (released) ledger.episodes = ledger.episodes.filter((e) => e !== seen);
          continue;
        }
        if (seen) seen.identity = next; // Later evidence must not turn an admitted sighting into a second notice.
      }
      for (const e of ledger.episodes) {
        let decoded;
        try { decoded = JSON.parse(e.identity); } catch { throw new Error('Invalid prompt episode identity; prompt delivery is held'); }
        if (!Array.isArray(decoded) || !['window', 'cause'].includes(decoded[0])) throw new Error('Invalid prompt episode identity; prompt delivery is held');
        const [kind, key, episode] = decoded;
        const recovered = kind === 'window' ? !ledger.sightings.some((s) => s.key === key && s.generation === episode && s.up)
          : causes.some((c) => c.key === key && c.episode === episode && c.status === 'recovered');
        if (recovered) e.status = 'recovered';
      }
      const reservedIdentities = new Set(windows.flatMap((w) => {
        const s = ledger.sightings.find((s) => s.key === w.key && s.up);
        const prior = s && ledger.episodes.find((e) => e.identity === JSON.stringify(['window', w.key, s.generation]) && e.repeatKey);
        const next = identity(w, ledger, false);
        return prior && prior.identity !== next ? [next] : [];
      }));
      for (const w of windows) {
        const key = identity(w, ledger), e = ledger.episodes.find((r) => r.identity === key);
        if (!key) continue;
        if (reservedIdentities.has(key)) continue;
        const sighting = ledger.sightings.find((s) => s.key === w.key && s.up);
        const reservedWindow = sighting && ledger.episodes.find((r) => r.identity === JSON.stringify(['window', w.key, sighting.generation]) && r.repeatKey);
        if (reservedWindow && reservedWindow !== e) continue;
        if (e?.status === 'accepted' || e?.status === 'recovered' || e?.repeatKey
          || heldInformation(e) || now - (e?.attemptedAt ?? 0) < retryAfter(e)) continue;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(w);
      }
      return [...groups.entries()].sort(([a], [b]) =>
        (ledger.episodes.find((e) => e.identity === a)?.attemptedAt ?? 0)
        - (ledger.episodes.find((e) => e.identity === b)?.attemptedAt ?? 0)).map(([identity, windows]) => ({
          identity, attemptedAt: ledger.episodes.find((e) => e.identity === identity)?.attemptedAt ?? 0, windows: windows.map((w) => {
          const sighting = ledger.sightings.find((s) => s.key === w.key && s.up), current = { ...w };
          for (const k of learnedFields) delete current[k];
          const learned = sighting.downAt !== undefined && Date.parse(w.at) <= sighting.downAt ? learnedSince(w, sighting.downAt) : w;
          return { ...current, ...newestLearning(learned, sighting.learning ?? {}) };
        }),
        loginSession: session, sightings: windows.map((w) => {
          const s = ledger.sightings.find((s) => s.key === w.key && s.up);
          return { key: w.key, generation: s?.generation };
        }),
      }));
    }); },
    async rememberHistory(observations, continuity = []) {
      locked((ledger) => {
        for (const run of continuity) {
          if (!Number.isFinite(run.firstAt) || !Number.isFinite(run.lastAt) || run.lastAt < run.firstAt || run.lastAt > now) {
            throw new Error('Invalid held prompt continuity; prompt delivery is held');
          }
          const repeat = ledger.repeats.find((r) => r.owner === run.owner);
          if (repeat && run.firstAt - repeat.lastSeenAt < DAY) repeat.lastSeenAt = Math.max(repeat.lastSeenAt, run.lastAt);
        }
      });
      const windows = new Map();
      for (const observation of observations) {
        const session = currentLogin();
        if (observation.login !== undefined && observation.login !== session) continue;
        locked((ledger) => {
          if (ledger.loginSession !== session) return;
          const present = new Set(observation.windows.map((w) => w.key));
          for (const w of windows.values()) if (w.up && !present.has(w.key)) { w.up = false; w.downAt = observation.at; }
          for (const w of observation.windows) {
            let seen = windows.get(w.key);
            if (!seen) {
              const known = ledger.repeatSightings.find((r) => r.key === w.key && r.at <= observation.at && r.seenAt >= observation.at);
              const current = ledger.sightings.find((s) => s.key === w.key && s.up && s.downAt !== undefined && s.downAt < observation.at);
              seen = { key: w.key, generation: known?.generation ?? current?.generation ?? digest(['window', session, w.key]),
                at: known?.at ?? observation.at, up: true };
              windows.set(w.key, seen);
            } else if (!seen.up) {
              seen.generation = digest(['window', session, w.key, seen.downAt]); seen.at = observation.at; seen.up = true;
            }
            let r = ledger.repeatSightings.find((r) => r.key === w.key && r.generation === seen.generation);
            if (!r) {
              r = { key: w.key, owner: w.owner, generation: seen.generation, at: seen.at, seenAt: observation.at, up: false };
              ledger.repeatSightings.push(r);
            } else { r.at = Math.min(r.at, seen.at); r.seenAt = Math.max(r.seenAt, observation.at); }
            if (causes.some((c) => c.windows.some((m) => `${m.owner} ${m.id}` === w.key))) r.attributed = true;
          }
        });
        await this.reportRepeats(null, null, { prepareOnly: true, historyAt: observation.at });
      }
    },
    // Type is evidence of repetition, not of a shared cause or permission to answer.
    async reportRepeats(tell, format, { prepareOnly = false, historyAt, beforeAttempt = Infinity } = {}) {
      const session = currentLogin(), at = historyAt ?? clock();
      const report = locked((ledger) => {
        if (session !== ledger.loginSession || (observedLogin !== undefined && session !== observedLogin)
          || (!prepareOnly && observedAt > ledger.observedAt)) return null;
        const eligible = (s) => !s.attributed;
        ledger.repeats = ledger.repeats.filter((r) => at - r.lastSeenAt < DAY
          || ledger.repeatSightings.some((s) => s.owner === r.owner && eligible(s) && s.up && s.at <= r.lastSeenAt));
        for (const r of ledger.repeats) {
          const last = Math.max(r.lastSeenAt, ...ledger.repeatSightings.filter((s) => s.owner === r.owner && eligible(s)).map((s) => s.seenAt));
          r.lastSeenAt = last;
        }
        let next = null;
        for (const owner of new Set([...ledger.repeatSightings.map((s) => s.owner), ...ledger.repeats.map((r) => r.owner)])) {
          const all = ledger.repeatSightings.filter((s) => s.owner === owner && eligible(s));
          const recent = all.filter((s) => s.at <= at && at - s.at <= HOUR), standing = all.filter((s) => s.up && s.at <= at);
          const members = recent.length >= 3 ? recent : standing.length >= 3 ? standing : [];
          let repeat = ledger.repeats.find((r) => r.owner === owner);
          const created = !repeat;
          if (!repeat && members.length >= 3) {
            const fresh = members.filter((s) => !ledger.episodes.some((e) => e.identity === JSON.stringify(['window', s.key, s.generation])
              && possiblyReported(e)));
            if (!fresh.length) continue;
            repeat = { owner, inboundKey: digest(['prompt-repeat', session, owner, members[0].generation]),
              firstAt: Math.min(...members.map((s) => s.at)), lastSeenAt: Math.max(...members.map((s) => s.seenAt)),
              count: members.length, unreported: fresh.length };
            ledger.repeats.push(repeat);
          }
          if (!repeat) continue;
          for (const s of created ? members : []) {
            const identity = JSON.stringify(['window', s.key, s.generation]);
            let e = ledger.episodes.find((e) => e.identity === identity);
            if (possiblyReported(e)) continue;
            if (!e) {
              e = { identity, inboundKey: digest(['prompt-admission', identity]), status: s.up ? 'pending' : 'recovered', attempts: 0 };
              ledger.episodes.push(e);
            }
            e.repeatKey = repeat.inboundKey;
          }
          if (!['accepted', 'retired'].includes(repeat.outcome) && !heldInformation(repeat) && at - (repeat.attemptedAt ?? 0) >= retryAfter(repeat)
            && (repeat.attemptedAt ?? 0) <= beforeAttempt
            && (!next || (repeat.attemptedAt ?? 0) < (next.attemptedAt ?? 0))) next = repeat;
        }
        if (!next || prepareOnly) return null;
        next.neverSent = next.attemptedAt === undefined || (next.neverSent === true && next.outcome === 'blocked');
        next.attemptedAt = at;
        next.outcome = next.informationalAttemptedAt === undefined ? 'unconfirmed' : 'informational-unconfirmed';
        return { ...next };
      });
      if (!report) return false;
      const text = format(report);
      const information = { informational: true, quiet: true, inboundKey: report.inboundKey, logged: text };
      let result, attemptedAt = at;
      if (report.informationalAttemptedAt !== undefined) result = await tell(text, information);
      else {
        result = await tell(text, { quiet: true, actionable: true, inboundKey: report.inboundKey, logged: text, promptGuard: () => {
          const session = currentLogin();
          return (ledger) => session === ledger.loginSession && ledger.repeats.some((r) => r.inboundKey === report.inboundKey && r.attemptedAt === at);
        } });
        locked((ledger) => {
          const r = ledger.repeats.find((r) => r.inboundKey === report.inboundKey);
          if (r?.attemptedAt === at && r.informationalAttemptedAt === undefined) {
            r.outcome = result.ok ? 'accepted' : result.blocked ? 'blocked' : 'unconfirmed';
            if (!result.blocked || result.ok) r.possiblySent = true;
          }
        });
        if (result.missingRecipient && report.neverSent) {
          const informationSession = currentLogin(), informationAt = clock();
          const reserved = locked((ledger) => {
            const r = ledger.repeats.find((r) => r.inboundKey === report.inboundKey);
            if (!r || r.attemptedAt !== at || ledger.loginSession !== informationSession
              || ledger.routes.some((r) => r.inboundKey === report.inboundKey)) return false;
            r.informationalAttemptedAt = informationAt; r.attemptedAt = informationAt; r.outcome = 'informational-unconfirmed';
            return true;
          });
          if (reserved) { attemptedAt = informationAt; result = await tell(text, information); }
        }
      }
      locked((ledger) => {
        const r = ledger.repeats.find((r) => r.inboundKey === report.inboundKey);
        if (!r || r.attemptedAt !== attemptedAt) return;
        if (r.informationalAttemptedAt === undefined) {
          r.outcome = result.ok ? 'accepted' : result.blocked ? 'blocked' : 'unconfirmed';
          if (result.ok) for (const e of ledger.episodes.filter((e) => e.repeatKey === r.inboundKey)) {
            if (e.status !== 'recovered') e.status = 'accepted';
            e.acceptedAt = attemptedAt; e.outcome = 'accepted';
          }
          if (result.ok !== false || result.timedOut || result.uncertain) r.possiblySent = true;
          return;
        }
        if (result.ok === false && result.timedOut === true) r.informationalTimeouts = (r.informationalTimeouts ?? 0) + 1;
        r.outcome = result.ok === true ? 'informational-sent' : result.ok === false && result.timedOut === true ? 'informational-timed-out'
          : result.ok === false && result.uncertain !== true ? 'informational-failed' : 'informational-unconfirmed';
        if (result.ok) for (const e of ledger.episodes.filter((e) => e.repeatKey === r.inboundKey)) {
          e.informationalAttemptedAt = attemptedAt; e.outcome = 'informational-sent';
        }
      });
      return true;
    },
    async send(selection, text, tell, options) {
      const session = currentLogin();
      let now = clock();
      const attempt = locked((ledger) => {
        if (!currentSelection(ledger, selection, session)) return null;
        const key = identity(selection.windows[0], ledger, false);
        if (!key || key !== selection.identity) return null;
        let e = ledger.episodes.find((r) => r.identity === key);
        if (!e) {
          const cause = causes.find((c) => JSON.stringify(['cause', c.key, c.episode]) === key);
          const retained = ledger.sightings.find((s) => s.key === selection.windows[0].key && s.up)?.cause?.inboundKey;
          const inboundKey = retained ?? cause?.inboundKey ?? digest(['prompt-admission', key]);
          if (!identifier(inboundKey) || ledger.episodes.some((r) => r.inboundKey === inboundKey)) throw new Error('Prompt admission key is invalid or reused by another episode; delivery is held');
          e = { identity: key, inboundKey, status: 'pending', attempts: 0 }; ledger.episodes.push(e);
        }
        if (e.status !== 'pending' || e.repeatKey || heldInformation(e) || now - (e.attemptedAt ?? 0) < retryAfter(e)) return null;
        const informational = e.informationalAttemptedAt !== undefined;
        // Held tries reached nobody. One with an unknown result may have.
        e.neverSent = e.attempts === 0 || (e.neverSent === true && e.outcome === 'blocked');
        e.attemptedAt = now; e.attempts += 1; e.outcome = informational ? 'informational-unconfirmed' : 'unconfirmed';
        if (informational) e.informationalAttemptedAt = now;
        return { inboundKey: e.inboundKey, informational };
      }); // Before the recipient can accept it, including when the caller is cancelled.
      if (!attempt) return { ok: false };
      const { inboundKey, informational } = attempt;
      const sendInformation = async (result) => {
        const information = options?.informationalText ?? 'A system prompt needs authorized review. No authorized prompt recipient is configured; this episode has not been admitted. '
          + PASS_ON;
        const notice = await tell(information, { informational: true, quiet: true, logged: 'Prompt episode information only (content not kept)', inboundKey });
        locked((ledger) => {
          const e = ledger.episodes.find((r) => r.inboundKey === inboundKey);
          if (e.informationalAttemptedAt === now) {
            const timedOut = notice.ok === false && notice.timedOut === true;
            if (timedOut) e.informationalTimeouts = (e.informationalTimeouts ?? 0) + 1;
            e.outcome = notice.ok === true ? 'informational-sent' : timedOut ? 'informational-timed-out'
              : notice.ok === false && notice.uncertain !== true ? 'informational-failed' : 'informational-unconfirmed';
          }
        });
        return { ...result, admitted: false, informationalAttempted: true };
      };
      if (informational) return sendInformation({ ok: false, blocked: true, missingRecipient: true });
      const r = await tell(text, { ...options, actionable: true, inboundKey, promptGuard: () => {
        const session = currentLogin();
        return (ledger) => currentSelection(ledger, selection, session);
      } });
      locked((ledger) => {
        const e = ledger.episodes.find((r) => r.inboundKey === inboundKey);
        if (r.ok) { if (e.status !== 'recovered') e.status = 'accepted'; e.acceptedAt = now; e.outcome = 'accepted'; }
        else if (e.status === 'pending' && e.attemptedAt === now) e.outcome = r.blocked ? 'blocked' : 'unconfirmed';
      });
      if (r.missingRecipient) {
        const session = currentLogin();
        const informationalAt = clock();
        const reserved = locked((ledger) => {
          const e = ledger.episodes.find((r) => r.inboundKey === inboundKey);
          // A prior attempt may already have admitted it. An ordinary queue cannot deduplicate that uncertainty.
          if (!currentSelection(ledger, selection, session) || e.status !== 'pending' || !e.neverSent || e.attemptedAt !== now || e.informationalAttemptedAt !== undefined
            || ledger.routes.some((r) => r.inboundKey === inboundKey)) return false;
          e.informationalAttemptedAt = informationalAt; e.attemptedAt = informationalAt; e.outcome = 'informational-unconfirmed';
          return true;
        });
        if (reserved) { now = informationalAt; return sendInformation(r); }
      }
      return r;
    },
  };
}

// This reservation belongs only to a bounded prompt worker, never to ledger readers or writers.
export async function promptJob(state, kind, work) {
  if (!['heartbeat', 'check-in'].includes(kind)) throw new Error('Invalid prompt job');
  fs.mkdirSync(state, { recursive: true, mode: 0o700 });
  const file = path.join(state, `prompt-${kind}.txn.db`);
  fs.closeSync(fs.openSync(file, 'a', 0o600));
  const { DatabaseSync } = sqlite(), transaction = new DatabaseSync(file);
  try { transaction.exec('PRAGMA busy_timeout = 0; BEGIN IMMEDIATE'); }
  catch (e) {
    transaction.close();
    if (e.errcode === 5) return false;
    throw e;
  }
  try { await work(); return true; }
  finally { transaction.close(); }
}

// An operator supplies an existing authorized door, not a command to grant trust.
// Fixed argv, no shell; the prompt is a JSON field on stdin, never executable input.
export function runPromptRecipient(program, request, timeoutMs = 20000) {
  return new Promise((resolve) => {
    let output = '', ended = false, failed = false;
    const grouped = process.platform !== 'win32';
    const child = spawn(program[0], program.slice(1), { stdio: ['pipe', 'pipe', 'ignore'], shell: false, detached: grouped });
    let escalation;
    const stop = (signal) => {
      if (!child.pid) return;
      try { if (grouped) process.kill(-child.pid, signal); else child.kill(signal); }
      catch (e) { if (e.code !== 'ESRCH') throw e; }
    };
    const finish = (result) => { if (ended) return; ended = true; clearTimeout(timer); clearTimeout(escalation); resolve(result); };
    const terminate = () => {
      if (failed) return;
      failed = true;
      stop('SIGTERM');
      escalation = setTimeout(() => stop('SIGKILL'), 250);
    };
    const timer = setTimeout(terminate, timeoutMs);
    child.on('error', () => finish(null));
    child.stdin.on('error', () => {}); // The exit/error event determines the result.
    child.stdout.on('data', (chunk) => {
      output += chunk;
      if (Buffer.byteLength(output) > 8192) terminate();
    });
    child.on('close', (code) => {
      if (failed || code !== 0) return finish(null);
      try { finish(JSON.parse(output)); } catch { finish(null); }
    });
    child.stdin.end(JSON.stringify(request));
  });
}

// `blocked` promises that no deliver request was made: the ordinary notice may follow it.
export function authorizedPromptTell({ recipient, agent, execute = runPromptRecipient, reserve }) {
  return async (text, { inboundKey } = {}) => {
    const program = recipient?.program;
    if (recipient?.protocol !== PROTOCOL || !Array.isArray(program) || !program.length
      || !program.every((a) => typeof a === 'string' && !a.includes('\0')) || !path.isAbsolute(program[0]) || !identifier(inboundKey)) {
      return { ok: false, blocked: true, ...(recipient === undefined && identifier(inboundKey) ? { missingRecipient: true } : {}),
        error: 'Prompt delivery held: configure prompt_delivery with an existing authorized, idempotent recipient; no trust was changed' };
    }
    const fixedProgram = Object.freeze([...program]);
    const scope = { protocol: PROTOCOL, agent, inbound_key: inboundKey };
    const capabilities = await execute(fixedProgram, { ...scope, kind: 'capabilities' });
    if (capabilities?.protocol !== PROTOCOL || capabilities.authorized !== true || capabilities.can_act !== true || capabilities.idempotent !== true) {
      return { ok: false, blocked: true, error: 'Prompt recipient cannot confirm authorized same-turn access and idempotent admission; nothing was sent' };
    }
    if (reserve) {
      let committed, why;
      try { committed = await reserve(fixedProgram, (reason) => { why = reason; }); }
      catch { return { ok: false, blocked: true, error: 'Prompt delivery held: shared admission state could not be reserved; repair the ledger or retry after its writer ends. Nothing was sent' }; }
      if (committed !== true) return { ok: false, blocked: true, ...(why ? { [why]: true } : {}), error: 'Prompt delivery held: this key has an informational notice, a recovered episode, a different recipient or a changed prompt observation. A fresh authorized continuation is required; no second notice was sent' };
    }
    const receipt = await execute(fixedProgram, { ...scope, kind: 'deliver', message: text });
    if (receipt?.protocol !== PROTOCOL || receipt.inbound_key !== inboundKey || receipt.accepted !== true) {
      return { ok: false, error: 'Prompt delivery unconfirmed; the same inbound key will be checked again, never sent through a different route' };
    }
    return { ok: true, admitted: true, inboundKey, error: null };
  };
}
