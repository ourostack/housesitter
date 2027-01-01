import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

// matrix emits the one finite job input. Forward its environment to the XCTest runner, not the app.
// resource regenerates the bundled copy; verify consumes raw native-results.py attempts with the
// complete hosted job's seconds, producers and verified-owned shutdown evidence.
// Export each attempt's xcresult attachments without renaming/collapsing method associations.
const root = new URL('../', import.meta.url);
export const reference = JSON.parse(readFileSync(new URL('spec/native-reference.json', root), 'utf8'));
const selector = (method) => `HousesitterUITests/${method.replace(/\(\)$/, '')}`;
const key = (record) => `${record.family}:${record.method}`;
const fail = (message) => { throw new Error(`Native proof: ${message}`); };
const count = (values) => {
  const counts = new Map();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts].sort(([a], [b]) => a.localeCompare(b));
};
const sceneRoutes = {
  house: ['the clock on the house', 'the house', 'its own work'],
  part: ['what you asked for', "a part's recorded wait"],
  mac: ['a Mac', 'controlling a Mac, typing'],
  chat: ['the chat', 'the chat, typing', 'the chat, scrolled up'],
};

export function gestureSignature(title) {
  if (typeof title !== 'string') fail('native activities must be strings');
  const text = title.normalize('NFC').trim().replace(/\s+/gu, ' ').replace(/"([^"]*)"/g, (quoted, label) => {
    // page-sample.py derives these row timestamps from its current clock. The row, action and geometry stay exact.
    if (!/^(Studio,|Garage mini,|What you asked for,|Prepare a garden open day,|Put last summer's photos in one album,)/.test(label)) return quoted;
    return `"${label.replace(/\b(Build agent needs your OK before|(?:Studio|Garage mini), Frozen since|Ada’s agent continues at|the latest at) ((?:[01]?\d|2[0-3]):[0-5]\d(?: ?(?:AM|PM))?)(?=$|[, ])/g, '$1 <sample-clock>')}"`;
  });
  return /^(Double[ -]tap|Tap|Pinch|Press|Swipe|Type|Rotate|Set device orientation)\b/i.test(text) ? text : null;
}

function artifactIdentity(artifact) {
  if (!Number.isInteger(artifact.root) || artifact.root < 0 || typeof artifact.path !== 'string' ||
    !artifact.path || /^[\\/]|^[a-z]:/i.test(artifact.path)) fail('artifact needs a relative exported root/path identity');
  const parts = artifact.path.split(/[\\/]/);
  if (parts.some((part) => !part || part === '.' || part === '..')) fail('malformed exported artifact path');
  return `${artifact.root}:${parts.join('\\').toLowerCase()}`;
}

function validateArtifact(artifact) {
  if (!artifact || typeof artifact.name !== 'string' || !Number.isFinite(artifact.bytes) ||
    artifact.bytes < 0 || !/^[a-f0-9]{64}$/.test(artifact.sha256 ?? '')) fail('malformed raw artifact content/identity metadata');
  artifactIdentity(artifact);
  if (artifact.name.endsWith('.png') && artifact.validation !== 'png-decoded') fail('PNG needs complete decoded recorded content');
  if (artifact.name.endsWith('.json') && (artifact.validation !== 'json-parsed' ||
    !Object.hasOwn(artifact, 'jsonContent'))) fail('JSON needs parsed recorded content');
  if (artifact.name.endsWith('.txt') && (artifact.validation !== 'text-decoded' ||
    typeof artifact.textContent !== 'string')) fail('text needs decoded recorded content');
  if (artifact.name.endsWith('.mp4') && artifact.validation !== 'mp4-decoded') fail('movie needs verified hosted AVFoundation decode, not structural metadata');
  if (artifact.decodeSource !== undefined) {
    if (!artifact.name.endsWith('.mp4') || !artifact.decodeSource || artifact.decodeSource.name !== 'native-movie-decoded.json') fail('decoder metadata needs its actual native movie');
    validateArtifact(artifact.decodeSource);
    if (!isDeepStrictEqual(artifact.decodeSource.jsonContent, artifact.decode)) fail('raw native decoder metadata disagrees with its movie');
  }
  if (/\.(json|txt)$/.test(artifact.name)) {
    if (typeof artifact.textContent !== 'string' || Buffer.byteLength(artifact.textContent) !== artifact.bytes ||
      createHash('sha256').update(artifact.textContent).digest('hex') !== artifact.sha256) fail('inconsistent recorded text/JSON bytes or digest');
    if (artifact.name.endsWith('.json')) {
      let parsed;
      try { parsed = JSON.parse(artifact.textContent); } catch { fail('invalid recorded JSON content'); }
      if (!isDeepStrictEqual(parsed, artifact.jsonContent)) fail('inconsistent recorded JSON document');
    }
  }
}

function verifyFeelPairs(artifacts, job, cases) {
  const groups = new Map();
  for (const artifact of artifacts.filter(({ name }) => /^ouro-feel-.*\.(json|txt)$/.test(name))) {
    if (typeof artifact.group !== 'string' || !artifact.group) fail(`${job.id} Feel export has no capture group identity`);
    const group = groups.get(artifact.group) ?? [];
    group.push(artifact);
    groups.set(artifact.group, group);
  }
  for (const [id, group] of groups) {
    const json = group.filter(({ name }) => name.endsWith('.json'));
    const text = group.filter(({ name }) => name.endsWith('.txt'));
    if (json.length !== 1 || text.length !== 1 || json[0].method !== text[0].method ||
      json[0].name.slice(0, -5) !== text[0].name.slice(0, -4)) fail(`${job.id} duplicate/missing/inconsistent Feel capture ${id}`);
    const content = json[0].jsonContent;
    const owner = cases.find(({ method }) => method === json[0].method);
    if (!content || typeof content.check !== 'string' || typeof content.summary !== 'string' || typeof content.passed !== 'boolean' ||
      (owner?.result === 'passed' && content.passed !== true) ||
      json[0].name !== `ouro-feel-${content.check.replace(/\s+/gu, '-')}.json` ||
      text[0].textContent.split(/\r?\n/)[0] !== `${content.passed ? 'PASS' : 'FAIL'} ${content.check}: ${content.summary}`) fail(`${job.id} inconsistent/failed Feel JSON/text content ${id}`);
  }
}

const attachmentName = ({ name, type }) => {
  const cleaned = name.replace(/_\d+_[0-9A-F-]{36}(?=\.)/g, '');
  return type === 'public.png' && !cleaned.endsWith('.png') ? `${cleaned}.png` : cleaned;
};
const completeReference = ({ attachmentEvidence }) =>
  ['database-and-exported-png', 'sdk-and-exported-png'].includes(attachmentEvidence);
const attachmentKeys = (original, attachments) => attachments.map((attachment) => JSON.stringify(
  original.attachmentEvidence === 'sdk-and-exported-png' ? [attachmentName(attachment)] : [attachmentName(attachment), attachment.type]));
const originalDuo = JSON.parse(readFileSync(new URL('spec/native-duo-sdk.json', root), 'utf8'));
const duoRecords = reference.cases.filter(({ family }) => family === 'duo');
if (originalDuo.schema !== 1 || originalDuo.executed !== false || !Array.isArray(originalDuo.cases) ||
  originalDuo.cases.length !== duoRecords.length || new Set(originalDuo.cases.map(({ method }) => method)).size !== duoRecords.length) {
  fail('original Duo SDK reference has missing/extra/duplicate cases or invalid provenance');
}
for (const sdk of originalDuo.cases) {
  const original = duoRecords.find(({ method }) => method === sdk.method);
  if (!original || sdk.result !== original.result || !/^[a-f0-9]{64}$/.test(sdk.activitySha256) ||
    !Array.isArray(sdk.gestures) || sdk.gestures.some((title) => gestureSignature(title) === null) ||
    !Array.isArray(sdk.attachments) || !Array.isArray(sdk.exports)) fail('inconsistent original Duo SDK reference');
  if (!isDeepStrictEqual(count(sdk.attachments.map(attachmentName)), count(sdk.exports.map(({ name }) => name)))) {
    fail('original Duo SDK reference has missing/extra exported attachments');
  }
  for (const artifact of sdk.exports) {
    if (artifact.method !== sdk.method || typeof artifact.textContent !== 'string' ||
      Buffer.byteLength(artifact.textContent) !== artifact.bytes ||
      createHash('sha256').update(artifact.textContent).digest('hex') !== artifact.sha256 ||
      (artifact.name.endsWith('.json') && !isDeepStrictEqual(JSON.parse(artifact.textContent), artifact.jsonContent))) {
      fail('original Duo SDK reference has inconsistent recorded content/hash/association');
    }
  }
  verifyFeelPairs(sdk.exports, { id: 'original-duo-sdk' }, [sdk]);
  if (!isDeepStrictEqual(count(sdk.exports.filter(({ name }) => name.endsWith('.json'))
    .map(({ jsonContent }) => `Ouro Feel: ${jsonContent.check}`)), count(original.checks))) {
    fail('original Duo SDK exported checks disagree with the preserved named checks');
  }
  // Keep the measured revision's gestures (including #2105) distinct from the older SDK recording.
  original.sdkOriginal = sdk;
  original.attachments = sdk.attachments.map((attachment) => ({ name: attachmentName(attachment), type: attachment.type }));
  original.attachmentEvidence = 'sdk-and-exported-png';
}
const originalFold = JSON.parse(readFileSync(new URL('spec/native-fold-sdk.json', root), 'utf8'));
const foldRecords = reference.cases.filter(({ family }) => family === 'fold');
if (originalFold.schema !== 1 || originalFold.executed !== false || !Array.isArray(originalFold.cases) ||
  originalFold.cases.length !== foldRecords.length || new Set(originalFold.cases.map(({ method }) => method)).size !== foldRecords.length) {
  fail('original fold SDK reference has missing/extra/duplicate cases or invalid provenance');
}
for (const sdk of originalFold.cases) {
  const original = foldRecords.find(({ method }) => method === sdk.method);
  if (!original || sdk.result !== original.result || !Array.isArray(sdk.partitions) ||
    !['activitySha256', 'gestureSha256', 'attachmentSha256', 'exportSha256'].every((key) => /^[a-f0-9]{64}$/.test(sdk[key]))) {
    fail('inconsistent original fold SDK identity/content reference');
  }
  if (sdk.partitions.length !== (original.partitions?.length ?? 0) ||
    new Set(sdk.partitions.map(({ hour, posture, route }) => `${hour}:${posture}:${route}`)).size !== sdk.partitions.length) {
    fail('original fold SDK reference has missing/extra/duplicate scenarios');
  }
  const attachments = [];
  for (const part of sdk.partitions) {
    const originalPart = original.partitions.find(({ hour, posture, route }) =>
      hour === part.hour && posture === part.posture && route === part.route);
    if (!originalPart || !part.captures || Object.values(part.captures).some((value) => !Number.isInteger(value) || value <= 0) ||
      !['attachmentSha256', 'exportSha256'].every((key) => /^[a-f0-9]{64}$/.test(part[key]))) fail('inconsistent original fold SDK scenario');
    const checks = Object.entries(part.captures).flatMap(([name, amount]) => Array(amount).fill(`Ouro Feel: ${name}`));
    if (!isDeepStrictEqual(count(checks), count(originalPart.checks))) fail('original fold SDK scenario lost/extra named checks');
    originalPart.attachments = Object.entries(part.captures).flatMap(([name, amount]) =>
      Array.from({ length: amount }, () => ['txt', 'json'].map((extension) => ({
        name: `ouro-feel-${name.replace(/\s+/gu, '-')}.${extension}`, type: null,
      }))).flat());
    attachments.push(...originalPart.attachments);
  }
  if (attachments.length !== sdk.nativeAttachments || sdk.nativeReferences < sdk.nativeAttachments) fail('inconsistent original fold SDK native capture counts');
  original.sdkOriginal = sdk;
  original.attachments = attachments;
  original.attachmentEvidence = 'sdk-and-exported-png';
}
const expectedAttachments = (original, { scenario }) => original.family === 'fold' && original.partitions && scenario.hour
  ? original.partitions.filter((part) => part.hour === scenario.hour && part.posture === scenario.posture &&
    scenario.routes.includes(part.route)).flatMap((part) => part.attachments)
  : original.hourAttachments && scenario.hour ? original.hourAttachments[scenario.hour] : original.attachments;
const supportArtifact = (artifact) => artifact.method == null && artifact.validation === 'text-decoded' &&
  /^(test-load|(?:first|second)-look-[0-9]+)\.txt$/.test(artifact.name) &&
  artifact.path.split(/[\\/]/).at(-1) === artifact.name;

/** Baseline durations are measured; partitions and reserves are estimates, not a performance result. */
export function createPlan() {
  const jobs = [];
  const add = (id, family, methods, scenario = {}, estimate = null, movie = false) => {
    const originals = methods.map((method) => {
      const record = reference.cases.find((record) => record.family === family && record.method === method);
      if (!record) fail(`unknown original ${family}:${method}`);
      return record;
    });
    const caseSeconds = estimate ?? originals.reduce((sum, record) => sum + record.seconds, 0);
    const reserve = family === 'app' || family === 'off-network'
      ? { boot: 171, native: 80, install: 25, upload: 35, movie: movie ? 80 : 0 }
      : { boot: family === 'feel' ? 171 : 125, native: family === 'feel' ? 80 : 101, install: 25, hub: family === 'feel' ? 0 : 35, upload: 25 };
    const expectedSeconds = caseSeconds + Object.values(reserve).reduce((a, b) => a + b, 0);
    if (expectedSeconds >= 600) fail(`${id} has no sufficient measured budget (${expectedSeconds.toFixed(3)}s)`);
    const scenes = scenario.routes?.flatMap((route) => sceneRoutes[route].filter((scene) => family === 'fold' || scene !== 'the clock on the house')
      .map((scene) => `${scene}, ${scenario.posture}, ${scenario.hour === '13' ? 'by day' : 'after dark'}`)) ?? [];
    jobs.push({
      id, family, selectors: methods.map(selector), scenario, expected: originals.map((original) => ({
        method: original.method, result: original.result, shots: expectedShots(original, { family, scenario }),
        attachments: expectedAttachments(original, { scenario }),
        attachmentEvidence: original.attachmentEvidence,
      })),
      checks: originals.map((original) => ({
        method: original.method,
        titles: original.partitions && scenario.hour
          ? original.partitions.filter((part) => part.hour === scenario.hour && part.posture === scenario.posture && scenario.routes.includes(part.route)).flatMap((part) => part.checks)
          : original.checks,
      })),
      gestures: originals.map((original) => ({
        method: original.method,
        signatures: (original.partitions && scenario.hour
          ? original.partitions.filter((part) => part.hour === scenario.hour && part.posture === scenario.posture && scenario.routes.includes(part.route)).flatMap((part) => part.gestures)
          : original.hourGestures && scenario.hour ? original.hourGestures[scenario.hour] : original.gestures).map(gestureSignature),
      })),
      scenes, caseSeconds: Number(caseSeconds.toFixed(3)), reserve, estimatedSeconds: Number(expectedSeconds.toFixed(3)),
      environment: { HOUSESITTER_NATIVE_JOB: id },
      producer: family === 'off-network' ? ['scripts/off-network-sample.mjs'] :
        family === 'app' ? ['scripts/page-sample.py', 'scripts/off-network-sample.mjs'] : ['scripts/page-sample.py'],
      movie: movie ? { name: 'midnight-every-mac-well.mp4', minimumSeconds: 12, minimumBytes: 1,
        minimumDecodedFps: 24, minimumDistinctRatio: 0.9, width: 1206, height: 2622,
        recorderContext: { fixture: 'midnight-every-mac-well', hour: '0' } } : null,
      fixtureLifetime: family === 'feel' ? { required: true, started: 'Native fixture started: ', stopped: 'Native fixture: ' } : null,
      nativeProfile: family === 'duo' || family === 'fold'
        ? { key: 'duo-fold', observed: { sdk: '27.1', sdkBuild: '24A94232', xcodeBuild: '27A9275', source: '9b5199d' } }
        : family === 'feel'
          ? { key: 'feel-phone', observed: { sdk: '27.3', sdkBuild: '24C60', xcodeBuild: '27C47', source: '9b5199d' } }
          : { key: 'app-off-network', observed: null },
      runner: null, build: 'released-profile-matched-tested-products', parallelTesting: false,
      optionalRawDiagnostics: ['test-load.txt', 'first-look-<seconds>.txt', 'second-look-<seconds>.txt'],
    });
  };
  // First-fit decreasing uses actual complete methods, leaving room for preparation and upload.
  const app = reference.cases.filter(({ family }) => family === 'app').sort((a, b) => b.seconds - a.seconds || a.method.localeCompare(b.method));
  const midnight = app.find(({ method }) => method === 'HouseTests/testFireworksAtMidnightWithEveryMacWell()');
  const bins = [{ methods: [midnight.method], seconds: midnight.seconds, movie: true }];
  for (const record of app.filter((record) => record !== midnight)) {
    const bin = bins.find((bin) => bin.seconds + record.seconds < (bin.movie ? 180 : 260));
    if (bin) { bin.methods.push(record.method); bin.seconds += record.seconds; }
    else bins.push({ methods: [record.method], seconds: record.seconds, movie: false });
  }
  bins.forEach((bin, index) => add(`app-${index + 1}`, 'app', bin.methods.sort(), {}, null, bin.movie));
  const duo = (name) => `DuoTests/${name}()`;
  add('duo-fold', 'duo', [duo('testAMacFollowsTheFold')]);
  add('duo-back', 'duo', [duo('testBackFromAMacOnTheShutPhone'), duo('testBackWhileFoldingOnAMac')]);
  add('duo-pages', 'duo', [duo('testFireworksOnTheShutPhone'), duo('testNothingBehindIsFoundOnTheOpenPhone'), duo('testTheMacBesideTheHouseMovesOnToTheNext')]);
  add('duo-chat', 'duo', [duo('testTheChatOnTheOpenPhone')]);
  for (const hour of ['13', '22']) add(`duo-houses-${hour}`, 'duo', [duo('testHousesOnTheFoldingPhone')], { hour },
    reference.cases.find((record) => record.family === 'duo' && record.method === duo('testHousesOnTheFoldingPhone')).scenarioSeconds[hour]);
  const feel = (name) => `FeelTests/${name}()`;
  for (const posture of ['open', 'half open']) {
    for (const hour of ['13', '22']) {
      // Four independently fresh routes. The clock is only on the house's start.
      for (const routes of [['house', 'part', 'mac'], ['chat']]) {
        const context = reference.foldRoutes.find((record) => record.posture === posture && record.hour === hour);
        add(`fold-${posture.replace(' ', '-')}-${hour}-${routes[0]}`, 'fold', [feel('testEveryScreenInEveryFold')],
          { posture, hour, routes }, routes.reduce((sum, route) => sum + context[route], 0) + 40);
      }
    }
  }
  add('fold-last-message', 'fold', [feel('testTheChatKeepsItsLastMessageOpenUpright'), feel('testTheChatKeepsItsLastMessageBesideAMac')]);
  for (const hour of ['13', '22']) add(`feel-screens-${hour}`, 'feel', [feel('testEveryScreen')],
    { posture: 'shut', hour, routes: ['house', 'part', 'mac', 'chat'] },
    reference.cases.find((record) => record.family === 'feel' && record.method === feel('testEveryScreen')).scenarioSeconds[hour]);
  add('feel-clock', 'feel', [feel('testTheClockOnTheHouse')]);
  add('feel-chat-notifications', 'feel', [feel('testUsesALongChat'), feel('testTappingANotification'), feel('testNothingOpensUnasked')]);
  add('off-network', 'off-network', reference.cases.filter(({ family }) => family === 'off-network').map(({ method }) => method));
  return { schema: 1, measuredHead: reference.head, measuredRuns: reference.runs, performanceClaim: false, jobs };
}

export function selectJob(id, plan = createPlan()) {
  if (typeof id !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id)) fail('supply one nonempty native job identifier');
  const job = plan.jobs.find((job) => job.id === id);
  if (!job) fail(`unknown selector/scenario ${id}; use native-plan.mjs matrix`);
  const canonical = createPlan().jobs.find((candidate) => candidate.id === id);
  if (!isDeepStrictEqual(job, canonical)) fail(`inconsistent selectors/scenario in ${id}`);
  return job;
}

export function assertInventory(plan = createPlan()) {
  const owners = ['AppUITests', 'DuoTests', 'FeelTests', 'HouseTests', 'OffNetworkTests', 'PagesTests'];
  const suite = fileURLToPath(new URL('app/UITests/', root));
  for (const file of readdirSync(suite, { recursive: true })) {
    if (file.endsWith('.swift') && !owners.some((owner) => file === `${owner}.swift`) &&
      /\bfunc test\w+\s*\(/.test(readFileSync(join(suite, file), 'utf8'))) fail(`unplanned native test source ${file}; measure and cover every new class`);
  }
  for (const owner of owners) {
    const source = readFileSync(new URL(`app/UITests/${owner}.swift`, root), 'utf8');
    const methods = [...source.matchAll(/\bfunc (test\w+)\s*\(/g)].map((match) => `${owner}/${match[1]}()`).sort();
    const expected = [...new Set(reference.cases.filter(({ method }) => method.startsWith(`${owner}/`)).map(({ method }) => method))].sort();
    if (!isDeepStrictEqual(methods, expected)) fail(`${owner} inventory changed; measure and explicitly cover every new/original method`);
  }
  const actual = new Set(plan.jobs.flatMap((job) => job.expected.map(({ method }) => key({ family: job.family, method }))));
  const expected = new Set(reference.cases.map(key));
  if (!isDeepStrictEqual(actual, expected)) fail('the complete original family/method inventory is not planned');
  for (const job of plan.jobs) selectJob(job.id, plan);
  return true;
}

function expectedShots(record, job) {
  return record.shots.filter(({ name }) => {
    if (!job.scenario.hour) return true;
    if (job.family === 'duo') return name.includes(`-${job.scenario.hour}-`);
    if (job.family === 'fold') {
      const prefix = `feel ${job.scenario.posture} ${job.scenario.hour === '13' ? 'by day' : 'after dark'} `;
      return name.startsWith(prefix) && job.scenario.routes.some((route) => sceneRoutes[route].some((scene) =>
        name === `${prefix}${scene === 'the clock on the house' ? 'the clock' : scene}.png`));
    }
    return true;
  });
}

function executionIdentity(source) {
  if (typeof source !== 'string' || !source || source.split(/[\\/]/).includes('..')) fail('native attempt needs its actual XCTest execution identity');
  const parts = source.replaceAll('\\', '/').split('/');
  const end = parts.findIndex((part) => part.endsWith('.xcresult'));
  if (end < 0) fail('native attempt needs its actual XCTest bundle identity');
  return parts.slice(0, end + 1).join('/');
}

function nativeAttempts(recording) {
  const result = [];
  for (const attempt of recording.attempts) {
    if (!Array.isArray(attempt.cases) || !Array.isArray(attempt.artifacts)) fail('malformed actual native attempt');
    const index = attempt.sdkMetadata?.find(({ path }) => path.split(/[\\/]/).at(-1) === 'index.json');
    const source = attempt.cases.find(({ databaseSource }) => databaseSource)?.databaseSource ?? index?.jsonContent?.bundle;
    const devices = new Set(attempt.cases.filter(({ deviceId }) => deviceId).map(({ deviceId }) => deviceId.toLowerCase()));
    if (devices.size > 1) fail('one actual native execution mixes SDK device identities');
    const device = [...devices][0] ?? (!attempt.cases.length ? `empty:${index?.path}` : '');
    const base = executionIdentity(source);
    const identity = `${base}|${device}`;
    const priors = new Map();
    for (const actual of attempt.cases) for (const prior of actual.rawOtherAttempts ?? []) {
      if (!prior || !Array.isArray(prior.cases)) fail('malformed retained prior native attempt');
      const priorBase = executionIdentity(prior.source);
      const priorDevices = new Set(prior.cases.filter(({ deviceId }) => deviceId).map(({ deviceId }) => deviceId.toLowerCase()));
      if (priorDevices.size > 1) fail('one prior native execution mixes SDK device identities');
      const matches = result.filter(({ executionBase }) => executionBase === priorBase);
      const key = !priorDevices.size && matches.length === 1 ? matches[0].execution : `${priorBase}|${[...priorDevices][0] ?? device}`;
      if (priors.has(key) && !isDeepStrictEqual(priors.get(key), prior)) fail('contradictory aliases of one raw native execution');
      priors.set(key, prior);
    }
    const projected = new Set();
    for (const [key, prior] of priors) {
      const alias = result.find(({ execution }) => execution === key);
      if (key === identity || alias) {
        const same = key === identity ? attempt.cases : alias.cases;
        const fields = ({ method, result, seconds, contexts, activities, attachments }) => ({ method, result, seconds, contexts, activities, attachments });
        if (!isDeepStrictEqual(same.map(fields), prior.cases.map(fields))) fail('inconsistent native execution alias');
        continue;
      }
      const currentMethods = new Set(attempt.cases.map(({ method }) => method));
      const priorMethods = new Set(prior.cases.map(({ method }) => method));
      const artifacts = prior.artifacts ?? attempt.artifacts.filter(({ method }) => priorMethods.has(method) && !currentMethods.has(method));
      if (!Array.isArray(artifacts)) fail('prior native attempt lacks raw exported artifacts');
      artifacts.forEach((artifact) => projected.add(artifactIdentity(artifact)));
      result.push({ ...prior, nativeJob: attempt.nativeJob ?? recording.nativeJob, job: recording.job, execution: key, executionBase: executionIdentity(prior.source), artifacts });
    }
    if (result.some(({ execution }) => execution === identity)) fail('duplicate actual native execution; an unneeded retry is not independent evidence');
    result.push({ ...attempt, execution: identity, executionBase: base, artifacts: attempt.artifacts.filter((artifact) => !projected.has(artifactIdentity(artifact))) });
  }
  return result;
}

function noVerdictBeforeFresh(attempt, later, recording) {
  const job = attempt.nativeJob ?? recording.nativeJob;
  return recording.job.startsWith('feel-') &&
    job?.name?.endsWith(` / ${recording.job} on iPhone Duo`) &&
    job.steps?.some(({ name, conclusion }) => name === 'The tests gave no result' && conclusion === 'success') &&
    later.some((value) => (value.nativeJob ?? recording.nativeJob)?.name?.endsWith(
      ` / ${recording.job} on iPhone Duo, on a fresh runner`));
}

/** Attempts stay separate. Only an explicitly exact retry of first-attempt failures is accepted. */
export function verifyRecordings(recordings, { requireDuration = true, requireCompleteReference = true } = {}) {
  const plan = createPlan();
  assertInventory(plan);
  if (!Array.isArray(recordings)) fail('recordings must be an array of raw job attempts');
  if (recordings.some((recording) => !recording || typeof recording !== 'object' ||
    !Array.isArray(recording.attempts) || recording.attempts.some((attempt) => !attempt || typeof attempt !== 'object'))) {
    fail('every raw recording needs its actual job and attempt objects');
  }
  const seen = new Set();
  const aggregate = new Map();
  for (const recording of recordings) {
    if (!recording || typeof recording !== 'object') fail('every raw recording must be a job object');
    const job = selectJob(recording.job);
    if (seen.has(job.id)) fail(`duplicate recording ${job.id}`);
    seen.add(job.id);
    const attempts = nativeAttempts(recording);
    if (!attempts.length || attempts.filter(({ cases }) => cases.length).length > (job.family === 'feel' ? 4 : 2)) fail(`${job.id} needs its raw first and optional failure-only second attempt per SDK job`);
    if (requireDuration && (!Number.isFinite(recording.seconds) || recording.seconds <= 0 || recording.seconds >= 600)) fail(`${job.id} actual entire hosted job must be below 600s`);
    if (!isDeepStrictEqual(recording.producers, job.producer)) fail(`${job.id} lacks producer evidence`);
    let remaining = job.expected;
    const jobAggregate = new Map(), perSDK = new Map();
    for (const [index, attempt] of attempts.entries()) {
      const sdk = attempt.nativeJob ?? recording.nativeJob;
      if (attempt.cases.length) {
        const count = (perSDK.get(sdk?.id) ?? 0) + 1;
        if (count > 2) fail(`${job.id} has extra/unnecessary retries within one actual SDK job`);
        perSDK.set(sdk?.id, count);
      }
      if (noVerdictBeforeFresh(attempt, attempts.slice(index + 1), recording)) {
        const expected = new Map(job.expected.map((value) => [value.method, value]));
        for (const actual of attempt.cases) {
          if (!expected.has(actual.method) || !['passed', 'failed', 'skipped'].includes(actual.result) ||
              !Number.isFinite(actual.seconds) || actual.seconds < 0 ||
              actual.result === 'skipped' && expected.get(actual.method).result !== 'skipped') fail(`${job.id} no-verdict SDK job has unknown/invalid cases or new skips`);
          if (actual.contexts?.length && !isDeepStrictEqual(actual.contexts, [{ job: job.id, method: actual.method, scenario: job.scenario }])) fail(`${job.id} no-verdict SDK case has inconsistent finite scenario context`);
        }
        for (const artifact of attempt.artifacts) {
          validateArtifact(artifact);
          if (artifact.method && !attempt.cases.some(({ method }) => method === artifact.method)) fail(`${job.id} no-verdict export has an unknown method`);
        }
        remaining = job.expected;
        jobAggregate.clear();
        continue;
      }
      if (!attempt.cases.length) {
        if (index === attempts.length - 1 && remaining.length) fail(`${job.id} a no-test retry is not proof`);
        continue;
      }
      if (!attempt || attempt.job !== job.id || !Array.isArray(attempt.cases) || !Array.isArray(attempt.artifacts) || attempt.cases.length !== remaining.length) fail(`${job.id} attempt ${index + 1} has missing/extra cases or attachments (a no-test retry is not proof)`);
      if (attempt.cases.some((actual) => !actual || typeof actual.method !== 'string')) fail(`${job.id} malformed raw native case`);
      const caseMethods = attempt.cases.map(({ method }) => method);
      if (new Set(caseMethods).size !== caseMethods.length) fail(`${job.id} duplicate method in raw attempt`);
      if (caseMethods.some((method) => !remaining.some((expected) => expected.method === method))) fail(`${job.id} missing/extra method in raw attempt`);
      if (attempt.cases.some((actual) => actual.result === 'skipped' && remaining.find(({ method }) => method === actual.method).result !== 'skipped')) fail(`${job.id} no new skips are allowed`);
      if (!attempt.cases.some(({ result }) => result === 'failed') && attempts.slice(index + 1).some(({ cases }) => cases.length)) {
        fail(`${job.id} has an unneeded retry of already passing cases`);
      }
      const identities = new Set();
      for (const artifact of attempt.artifacts) {
        validateArtifact(artifact);
        const identity = artifactIdentity(artifact);
        if (identities.has(identity)) fail(`${job.id} duplicate physical exported artifact identity ${identity}`);
        identities.add(identity);
        if (artifact.method != null) {
          const owner = attempt.cases.find(({ method }) => method === artifact.method);
          if (!owner) fail(`${job.id} artifact has unknown/nonexistent method ${artifact.method}`);
          if (artifact.name === 'housesitter-native-context.json' && !/^(Duo|Feel)Tests\//.test(owner.method)) fail(`${job.id} unexpected context on ${owner.method}`);
          if (owner.result === 'skipped' && !(artifact.name === 'housesitter-native-context.json' && /^DuoTests\//.test(owner.method))) fail(`${job.id} artifact attached to skipped method ${owner.method}`);
        } else if (!supportArtifact(artifact) && artifact.name !== job.movie?.name &&
          !(['duo', 'fold'].includes(job.family) && attempt.cases.some(({ method }) =>
            expectedShots(reference.cases.find((record) => record.family === job.family && record.method === method), job)
              .some((shot) => shot.name === artifact.name)))) {
          fail(`${job.id} extra unassociated artifact ${artifact.name}`);
        }
      }
      verifyFeelPairs(attempt.artifacts, job, attempt.cases);
      const methods = new Set();
      const failed = [];
      for (const actual of attempt.cases) {
        if (!actual || typeof actual !== 'object' || typeof actual.method !== 'string') fail(`${job.id} has a malformed native case`);
        const expected = remaining.find(({ method }) => method === actual.method);
        if (!expected || methods.has(actual.method)) fail(`${job.id} missing/extra/duplicate method ${actual.method}`);
        methods.add(actual.method);
        if (!['passed', 'failed', 'skipped'].includes(actual.result) || !Number.isFinite(actual.seconds) || actual.seconds < 0) fail(`${job.id} malformed case ${actual.method}`);
        const contextual = actual.method.startsWith('FeelTests/') || actual.method.startsWith('DuoTests/');
        const runtimeContext = { job: job.id, method: actual.method, scenario: job.scenario };
        if (actual.logContexts != null && !isDeepStrictEqual(actual.logContexts, actual.contexts)) fail(`${job.id} contradictory raw log/database scenario contexts for ${actual.method}`);
        if (contextual && (!Array.isArray(actual.contexts) || actual.contexts.length !== 1 ||
          !isDeepStrictEqual(actual.contexts[0], runtimeContext))) fail(`${job.id} missing/duplicate/inconsistent runtime scenario for ${actual.method}`);
        if (contextual) {
          const contexts = attempt.artifacts.filter((artifact) => artifact.method === actual.method && artifact.name === 'housesitter-native-context.json');
          if (contexts.length !== 1 || contexts[0].bytes <= 0 || !isDeepStrictEqual(contexts[0].context, runtimeContext) ||
            !isDeepStrictEqual(contexts[0].jsonContent, runtimeContext)) fail(`${job.id} missing/duplicate/inconsistent exported scenario context for ${actual.method}`);
        }
        if (!Array.isArray(actual.attachments)) fail(`${job.id} lacks raw attachment records for ${actual.method}`);
        // Account for exports on failed and delegated cases too; these raw records must not disappear in a retry.
        const original = reference.cases.find((record) => record.family === job.family && record.method === actual.method);
        const legacyNames = ['duo', 'fold'].includes(job.family) ? expectedShots(original, job).map(({ name }) => name) : [];
        const exported = attempt.artifacts.filter((artifact) => artifact.method === actual.method &&
          artifact.name !== 'housesitter-native-context.json' && !(legacyNames.includes(artifact.name) &&
          !actual.attachments.some((attachment) => attachmentName(attachment) === artifact.name)));
        if (!isDeepStrictEqual(count(exported.map(({ name }) => name)), count(actual.attachments.map(attachmentName))) ||
          exported.some(({ bytes }) => bytes <= 0)) fail(`${job.id} missing/extra exported attachments for ${actual.method}`);
        if (actual.result === 'skipped' && actual.attachments.length) fail(`${job.id} attachment records on skipped method ${actual.method}`);
        if (actual.result === 'failed' && expected.result === 'passed') { failed.push(expected); continue; }
        if (actual.result !== expected.result) fail(`${job.id} ${actual.method} ${actual.result}; expected ${expected.result} (no new skips)`);
        if (actual.result === 'passed') {
          if (!Array.isArray(actual.activities) || !Array.isArray(actual.attachments)) fail(`${job.id} lacks actual activities/attachments`);
          const sceneNames = Object.values(sceneRoutes).flat();
          const scenes = actual.activities.filter((title) => sceneNames.some((scene) => title.startsWith(`${scene}, `)));
          if (job.scenes.length && !isDeepStrictEqual(scenes, job.scenes)) fail(`${job.id} missing/extra/duplicate scene sequence ${actual.method}`);
          const checks = actual.activities.filter((title) => title.startsWith('Ouro Feel:'));
          if (!isDeepStrictEqual(count(checks), count(job.checks.find(({ method }) => method === actual.method).titles))) fail(`${job.id} missing/extra scenario checks for ${actual.method}`);
          const gestures = actual.activities.map(gestureSignature).filter((value) => value !== null);
          if (!isDeepStrictEqual(gestures, job.gestures.find(({ method }) => method === actual.method).signatures)) fail(`${job.id} missing/extra/inconsistent ordered scenario gestures for ${actual.method}`);
          const requiredAttachments = expectedAttachments(original, job);
          if (completeReference(original) && !isDeepStrictEqual(count(attachmentKeys(original, actual.attachments)),
            count(attachmentKeys(original, requiredAttachments)))) fail(`${job.id} missing/extra scenario attachment records for ${actual.method}`);
          const proof = jobAggregate.get(key(original)) ?? { checks: [], attachments: [] };
          proof.checks.push(...actual.activities.filter((title) => title.startsWith('Ouro Feel:')));
          proof.attachments.push(...attachmentKeys(original, actual.attachments));
          jobAggregate.set(key(original), proof);
          for (const shot of expectedShots(original, job)) {
            const found = attempt.artifacts.filter((artifact) => (artifact.name === shot.name ||
              artifact.name === `${shot.label}.png` || artifact.name === `first-${shot.name}` || artifact.name === `second-${shot.name}`) &&
              for (const [identity, proof] of jobAggregate) {
                const combined = aggregate.get(identity) ?? { checks: [], attachments: [] };
                combined.checks.push(...proof.checks);
                combined.attachments.push(...proof.attachments);
                aggregate.set(identity, combined);
              }.png` || artifact.name === `first-${shot.name}` || artifact.name === `second-${shot.name}`) &&
              (['app', 'feel', 'off-network'].includes(job.family) ? artifact.method === actual.method : !artifact.method || artifact.method === actual.method));
            if (found.length !== 1 || found[0].width !== shot.width || found[0].height !== shot.height || found[0].bytes <= 0) fail(`${job.id} missing/duplicate/wrong-dimension screenshot ${shot.name}`);
            if (found[0].method && found[0].method !== actual.method) fail(`${job.id} screenshot belongs to another method: ${shot.name}`);
          }
        }
      }
      const requiredPngs = attempt.cases.filter(({ result }) => result === 'passed').flatMap(({ method }) =>
        expectedShots(reference.cases.find((record) => record.family === job.family && record.method === method), job));
      const failedMethods = attempt.cases.filter(({ result }) => result === 'failed').map(({ method }) => method);
      const failureShots = failedMethods.flatMap((method) => expectedShots(reference.cases.find((record) => record.family === job.family && record.method === method), job));
      const proofPngs = attempt.artifacts.filter((artifact) => Number.isFinite(artifact.width) && !failedMethods.includes(artifact.method) &&
        !(artifact.method == null && failureShots.some((shot) => shot.name === artifact.name)));
      if (proofPngs.length !== requiredPngs.length) fail(`${job.id} extra/missing screenshot recordings in attempt ${index + 1}`);
      remaining = failed;
      if (!remaining.length && attempts.slice(index + 1).some(({ cases }) => cases.length)) fail(`${job.id} has an unneeded/empty retry`);
    }
    if (remaining.length) fail(`${job.id} still has failed required cases`);
    if (job.movie) {
      const movies = recording.attempts.flatMap((attempt) => attempt.artifacts).filter(({ name }) => name === job.movie.name);
      if (movies.length !== 1 || !movies[0].movie || movies[0].bytes < job.movie.minimumBytes ||
        !Number.isFinite(movies[0].seconds) || movies[0].seconds < job.movie.minimumSeconds ||
        !Number.isFinite(movies[0].samples) || movies[0].samples <= 0 ||
        !Number.isFinite(movies[0].mediaBytes) || movies[0].mediaBytes <= 0) fail(`${job.id} lacks its real midnight movie and parsed duration/samples`);
      const movie = movies[0], decode = movie.decode;
      const decodedTracks = Array.isArray(movie.videoTracks) ? movie.videoTracks.map(({ id, samples, width, height }) => ({ id, frames: samples, width, height })) : null;
      const actualTracks = Array.isArray(decode?.tracks) ? decode.tracks.map(({ id, frames, width, height }) => ({ id, frames, width, height })) : null;
      if (!decode || decode.decoder !== 'AVFoundation' || decode.status !== 'completed' || decode.sha256 !== movie.sha256 ||
        decode.adapterSha256 !== createHash('sha256').update(readFileSync(new URL('scripts/native-movie.swift', root))).digest('hex') ||
        !Array.isArray(decodedTracks) || !decodedTracks.length || !isDeepStrictEqual(actualTracks, decodedTracks) ||
        decode.tracks.some(({ distinctFrames, frames }) => !Number.isInteger(distinctFrames) || distinctFrames < 2 || distinctFrames > frames) ||
        !Number.isFinite(decode.seconds) || Math.abs(decode.seconds - movie.seconds) > 0.05) fail(`${job.id} lacks trusted complete native movie decode for the original bytes/tracks`);
      if (decode.tracks.some(({ frames, distinctFrames, width, height }) => width !== job.movie.width || height !== job.movie.height ||
        frames / decode.seconds < job.movie.minimumDecodedFps || distinctFrames / frames < job.movie.minimumDistinctRatio)) {
        fail(`${job.id} native movie motion needs at least 24 decoded fps and 90% distinct frames at 1206×2622`);
      }
    }
  }
  if (seen.size !== plan.jobs.length) fail(`missing jobs: ${plan.jobs.filter(({ id }) => !seen.has(id)).map(({ id }) => id).join(', ')}`);
  for (const original of reference.cases.filter(({ result }) => result === 'passed')) {
    const proof = aggregate.get(key(original));
    if (!proof || !isDeepStrictEqual(count(proof.checks), count(original.checks)) ||
      (completeReference(original) &&
      !isDeepStrictEqual(count(proof.attachments), count(attachmentKeys(original, original.attachments))))) fail(`${key(original)} lost/extra named checks or attachment records across scenarios`);
  }
  const incomplete = reference.cases.filter((original) => !completeReference(original));
  if (requireCompleteReference && incomplete.length) fail(`complete original Duo/fold native attachment exports are still required for ${[...new Set(incomplete.map(({ family }) => family))].join(', ')}; legacy PNG/log inventory is not full-gate evidence`);
  // Reuse the collector's strict raw-ledger parser, independently of any formatter's verification flag.
  const ownership = recordings.map(({ job, seconds, run, sourceCommit, sourceEvent, nativeJob, ownedLedgers, attempts }) => ({
    job, seconds, run, sourceCommit, sourceEvent, nativeJob, ownedLedgers,
    attempts: attempts.map(({ cases, artifacts, sdkMetadata, ownedLedgers, rawLogs, nativeJob }) => ({ cases, artifacts, sdkMetadata, ownedLedgers, rawLogs, nativeJob })),
  }));
  const validation = spawnSync(process.platform === 'win32' ? 'python' : 'python3', ['-X', 'utf8', '-B', '-c',
    'import sys,runpy,json; m=runpy.run_path(sys.argv[1]); data=m["read_json"](sys.stdin.read()); print(json.dumps(m["verify_owned_recordings"](data["recordings"],data["requireDuration"])))',
    fileURLToPath(new URL('scripts/native-results.py', root))], {
    input: JSON.stringify({ recordings: ownership, requireDuration }), encoding: 'utf8', timeout: 45_000, maxBuffer: 1_000_000,
  });
  if (validation.error || validation.status !== 0) fail(`owned shutdown ledger verification failed: ${validation.error?.message ?? validation.stderr.trim()}`);
  return { jobs: seen.size, originalRecords: reference.cases.length, legacyComplete: incomplete.length === 0, performanceClaim: false,
    remaining: 'Actual hosted native jobs, source/toolchain/product identity, owned shutdown, scene/gesture geometry review, native movie decode, and 10–20 consecutive passing runs; this is not an equivalence or speed claim.' };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const command = process.argv[2];
  if (command === 'matrix') {
    assertInventory();
    console.log(JSON.stringify({ include: createPlan().jobs }));
  } else if (command === 'job') {
    console.log(JSON.stringify(selectJob(process.argv[3])));
  } else if (command === 'verify') {
    if (process.argv.length !== 4) fail('use native-plan.mjs verify RECORDINGS.json');
    console.log(JSON.stringify(verifyRecordings(JSON.parse(readFileSync(process.argv[3], 'utf8')))));
  } else if (command === 'resource') {
    assertInventory();
    writeFileSync(new URL('app/UITests/NativeCases.json', root), `${JSON.stringify(createPlan(), null, 2)}\n`);
  } else fail('use native-plan.mjs matrix, job ID, verify RECORDINGS.json, or resource');
}
