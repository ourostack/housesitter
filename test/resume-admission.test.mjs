// A blanket resume (more than a few sessions at once) is what froze the mini. restart-copilot --resume refuses it
// unless memory can clearly hold every lane; a small resume always goes, and an unreadable memory reading never holds one back.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RESUME_ADMISSION, resumeAdmission, resumeAfter, snapshot } from '../src/copilot-app.mjs';

test('resumeAdmission: a small resume (<= blanketMax) always goes', () => {
  assert.equal(resumeAdmission({ targetCount: 3, freeMB: 200 }).allow, true);
  assert.equal(resumeAdmission({ targetCount: 1, freeMB: null }).allow, true);
});

test('resumeAdmission: a blanket resume goes only when memory clearly fits every lane', () => {
  const need = 8 * RESUME_ADMISSION.perLaneMB + RESUME_ADMISSION.reserveMB;
  assert.equal(resumeAdmission({ targetCount: 8, freeMB: need }).allow, true);
  assert.equal(resumeAdmission({ targetCount: 8, freeMB: need - 1 }).allow, false);
});

test('resumeAdmission: the mini\'s storm (8 lanes from ~25 GB free) is refused, with a why', () => {
  const r = resumeAdmission({ targetCount: 8, freeMB: 25000 });
  assert.equal(r.allow, false);
  assert.equal(r.blanket, true);
  assert.match(r.why, /refusing to resume 8 sessions at once/);
  assert.match(r.why, /at most 3 at a time/);
});

test('resumeAdmission: an unreadable memory reading never holds a blanket resume back', () => {
  const r = resumeAdmission({ targetCount: 8, freeMB: null });
  assert.equal(r.allow, true);
  assert.equal(r.unmeasured, true);
});

const ids = Array.from({ length: 8 }, (_, i) => `aaaaaaaa-0000-4000-8000-00000000000${i}`);
const MID = [JSON.stringify({ type: 'user.message', data: {}, timestamp: new Date().toISOString() }), JSON.stringify({ type: 'assistant.turn_start', data: {}, timestamp: new Date().toISOString() })];
const mkDeps = (freeMB) => {
  const sent = [];
  return {
    sent,
    now: () => Date.now(),
    sleep: async () => {},
    freeMB: async () => freeMB,
    sql: async () => ids.map((id, i) => ({ id, title: `s${i}`, running: 1 })),
    historySize: () => 1000,
    history: () => ({ lines: MID, mtime: Date.now() }),
    send: async (id) => { sent.push(id); return { ok: true, reply: 'ok' }; },
  };
};

test('resumeAfter refuses a blanket resume under low memory and sends nothing', async () => {
  const d = mkDeps(25000); // ~25 GB free: not enough for 8 lanes
  const lines = [];
  const before = (await snapshot(d)).map((s) => ({ ...s, state: 'busy' }));
  const res = await resumeAfter({ before, opts: {}, startedAt: 0, restartedAt: 0, t: { grace: 0, concurrency: 1, delivery: 10, retry: 1, tries: 1 } }, d, (l) => lines.push(l));
  assert.equal(d.sent.length, 0, 'no session was sent a resume');
  assert.equal(res.length, 8);
  assert.ok(res.every((r) => /blanket resume refused/.test(r.outcome)));
  assert.ok(lines.some((l) => /blanket resume refused/.test(l)));
});

test('resumeAfter does not short-circuit when memory clearly fits every lane', async () => {
  const d = mkDeps(60000); // ~60 GB free: enough for 8 lanes — the gate must let it through to the real resume
  const before = (await snapshot(d)).map((s) => ({ ...s, state: 'busy' }));
  const res = await resumeAfter({ before, opts: {}, startedAt: 0, restartedAt: 0, t: { grace: 0, concurrency: 1, delivery: 10, retry: 1, tries: 1 } }, d, () => {}).catch(() => []);
  assert.ok(!res.some((r) => /blanket resume refused/.test(r.outcome || '')), 'the admission gate let the resume proceed');
});
