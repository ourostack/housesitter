import { createHash } from 'node:crypto';

// Shepherd owns the retained set, including its integrity checks and reader deadline.
// Keep the entire snapshot for rechecking, but report only this restart's requests.
async function inspect(deps, previous) {
  try {
    return await deps.inspectRetainedDeliveries({
      copilotHome: deps.home, state: deps.shepherdState, timeoutMs: 2000,
      ...(previous === undefined ? {} : { previous }),
    });
  } catch {
    // Reader errors can contain private paths or content.
    return null;
  }
}

const timestamp = (s) => typeof s === 'string' && new Date(s).toJSON() === s;
const id = (s) => typeof s === 'string' && /^[a-z0-9-]{1,128}$/i.test(s);
const unconfirmed = (s) => typeof s === 'string' && Object.hasOwn(outcomes, s);
const coverage = (result, reason = 'reader-error') => {
  if (!['complete', 'partial', 'unavailable'].includes(result?.scan) || !Array.isArray(result.reasons)) {
    return { scan: 'unavailable', reasons: [reason] };
  }
  const reasons = result.reasons.filter((r) => typeof r === 'string' && Object.hasOwn(problem, r));
  return { scan: result.scan, reasons, ...(timestamp(result.at) ? { at: result.at } : {}) };
};

const summary = (before, requests = []) => ({
  scope: 'retained-only', queue: 'unavailable', outstandingTotal: null, resent: 0, before, requests,
});

// An accepted send can be for a session created during settling. The checkpoint
// and resume lists are not an inventory of destinations on this app.
function project(previous, startedAt, at, skip) {
  if (!Number.isFinite(startedAt) || startedAt <= 0) return summary(coverage(null, 'unknown-start'));
  const before = { ...coverage(previous), at: new Date(at).toISOString() };
  const requests = [];
  for (const row of previous?.rows ?? []) {
    const known = id(row?.session_id) && id(row.request_id);
    const sent = timestamp(row?.sent_at) ? Date.parse(row.sent_at) : NaN;
    if (!known || !(sent <= at)) {
      if (before.scan === 'complete') before.scan = 'partial';
      if (!before.reasons.includes('invalid-previous')) before.reasons.push('invalid-previous');
      if (!known) continue;
    }
    const { session_id, request_id, history } = row;
    if (skip.some((p) => session_id.startsWith(p)) || !unconfirmed(history)) continue;
    // Without the time we cannot safely exclude a known request from this restart.
    if (sent < startedAt) continue;
    const delivery_state = row.delivery_state === 'accepted' ? 'accepted' : 'unknown';
    requests.push({ session_id, request_id, delivery_state, before: history });
  }
  return summary(before, requests);
}

export async function beforeQuit(deps, startedAt, skip) {
  const previous = startedAt > 0 ? await inspect(deps) : null;
  const at = deps.now();
  return { previous, at, status: project(previous, startedAt, at, skip) };
}

// A record stamp identifies a send, not the later observation. Check the whole
// saved comparison for corruption without interpreting Shepherd's own seal.
const checksum = (intent) => createHash('sha256').update(JSON.stringify([
  intent.started, intent.at, intent.from, intent.to, intent.options.skip, intent.deliveries,
])).digest('hex');

// The display cache is never evidence. Recover the original view from the
// matching handoff and pass the untouched snapshot to Shepherd for validation.
export function handoff(intent) {
  const d = intent?.deliveries;
  if (!d || d.started !== intent.started || d.from !== intent.from || typeof d.from !== 'string'
    || !Array.isArray(d.previous?.rows) || !Array.isArray(intent.options?.skip)
    || !Number.isSafeInteger(d.at) || !(d.at >= Date.parse(intent.started) && d.at <= intent.at)) return null;
  const status = project(d.previous, Number(intent.from.split(':')[1]), d.at, intent.options.skip);
  const check = d.recheck;
  if (check && intent.to && check.to === intent.to && check.prior && check.prior === d.previous.setStamp
    && timestamp(check.at) && Date.parse(check.at) >= intent.at && intent.deliveryChecksum === checksum(intent)) {
    return { previous: d.previous, status: compare(status, d.previous, check) };
  }
  return { previous: d.previous, status };
}

export async function afterStart(deps, previous, status, intent) {
  // Omission of `previous` means discovery. A missing handoff must never start a new scan.
  if (!status) return summary(coverage(null, 'missing-snapshot'));
  if (intent?.deliveries?.recheck) {
    const saved = handoff(intent);
    if (saved?.status.after) return saved.status;
  }
  const result = previous ? await inspect(deps, previous) : null;
  const check = { result, at: new Date(deps.now()).toISOString(), prior: previous?.setStamp, to: intent?.to };
  if (intent?.deliveries && previous) {
    intent.deliveries.recheck = check;
    intent.deliveryChecksum = checksum(intent);
  }
  return compare(status, previous, check);
}

function compare(status, previous, { result, at }) {
  const after = { ...coverage(result, previous ? 'reader-error' : 'missing-snapshot'), at };
  const key = (r) => `${r.session_id}:${r.request_id}`;
  const history = new Map();
  if (after.scan !== 'unavailable' && Array.isArray(result.rows)) {
    for (const [i, r] of result.rows.entries()) {
      const prior = previous.rows[i];
      if (prior?.stamp && r && prior.stamp === r.stamp && prior.session_id === r.session_id && prior.request_id === r.request_id
        && (r.history === 'received' || unconfirmed(r.history))) history.set(key(r), r.history);
    }
  }
  const requests = status.requests.map((r) => ({ ...r, after: history.get(key(r)) ?? 'unavailable' }));
  return { ...status, after, requests };
}

const problem = {
  'unknown-start': 'app start time unknown', 'missing-snapshot': 'no matching pre-quit snapshot',
  'invalid-previous': 'invalid pre-quit snapshot', deadline: 'timed out', 'cleanup-pending': 'reader cleanup pending',
  'reader-busy': 'reader still busy', 'reader-error': 'reader failed', 'prior-gap': 'pre-quit check incomplete',
  'read-error': 'could not read records or history', 'expired-or-missing': 'record expired or missing',
  'record-limit': 'record limit reached', 'byte-limit': 'read limit reached', changed: 'records changed during the check',
};
const outcomes = {
  not_observed: 'not seen in history', ambiguous: 'ambiguous evidence', unavailable: 'history unavailable',
};

// Rebuild the public shape, including nested last.json, rather than forwarding
// arbitrary persisted fields to the terminal or --json.
export function savedSends(record) {
  if (record?.intent) {
    const saved = record.intent.started === record.started && handoff(record.intent);
    return saved?.status ?? summary(coverage(null, 'missing-snapshot'));
  }
  const s = record?.queued_sends;
  if (!s) return;
  if (s.scope !== 'retained-only' || !Array.isArray(s.requests)) return summary(coverage(null, 'missing-snapshot'));
  const before = coverage(s.before);
  const after = s.after && coverage(s.after);
  const requests = [];
  for (const r of s.requests) {
    if (!id(r?.session_id) || !id(r.request_id) || !unconfirmed(r.before)) return summary(coverage(null, 'invalid-previous'));
    const { session_id, request_id } = r;
    const delivery_state = r.delivery_state === 'accepted' ? 'accepted' : 'unknown';
    const observed = after?.at && after.at >= before.at && after.scan !== 'unavailable' && (r.after === 'received' || unconfirmed(r.after));
    requests.push({ session_id, request_id, delivery_state, before: r.before, ...(after ? { after: observed ? r.after : 'unavailable' } : {}) });
  }
  return { ...summary(before, requests), ...(after ? { after } : {}) };
}

export function renderQueuedSends(s) {
  const lines = ['Queue unavailable; total waiting unknown. No queued sends replayed.'];
  for (const [when, check] of [['Before quit', s.before], ['After startup', s.after]]) {
    if (!check || check.scan === 'complete') continue;
    const why = check.reasons.map((r) => problem[r]).filter(Boolean);
    lines.push(`${when}: retained checks ${check.scan}${why.length ? ` (${why.join(', ')})` : ''}.`);
  }
  if (!s.requests.length) {
    if (s.before.scan === 'complete') lines.push('No unconfirmed sends found in the pre-quit records for this restart.');
    return lines.join('\n  ');
  }
  const unresolved = s.requests.filter((r) => r.after !== 'received');
  const received = s.requests.length - unresolved.length;
  const counts = [`${s.requests.length} unconfirmed before quit`];
  if (received) counts.push(`${received} confirmed received on recheck`);
  if (s.after && unresolved.length) counts.push(`${unresolved.length} still unconfirmed`);
  lines.push(`Retained sends as of ${s.after?.at ?? s.before.at}: ${counts.join(', ')}.`);
  if (received) lines.push('Confirmed request IDs: housesitter restart-copilot --status --json');
  if (unresolved.length) lines.push('Do not resend. Check the original requests:');
  for (const r of unresolved) {
    const admission = r.delivery_state === 'accepted' ? 'accepted' : 'acceptance unknown';
    lines.push(`${admission}, ${outcomes[r.after ?? r.before]}: shepherd messages ${r.session_id} --request-id ${r.request_id}`);
  }
  return lines.join('\n  ');
}
