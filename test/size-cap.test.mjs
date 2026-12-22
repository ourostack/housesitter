// A session whose history is over the cap is never resumed or re-sent a resume by any housesitter path: it is logged.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MAX_HISTORY_BYTES, isDone, resumeAfter, snapshot } from '../src/copilot-app.mjs';

const BIG = 'aaaaaaaa-0000-4000-8000-000000000001', SMALL = 'bbbbbbbb-0000-4000-8000-000000000002';
const MID = [JSON.stringify({ type: 'user.message', data: {}, timestamp: new Date().toISOString() }), JSON.stringify({ type: 'assistant.turn_start', data: {}, timestamp: new Date().toISOString() })];
const mkDeps = () => {
  const sent = [], held = [];
  return {
    sent, held,
    // Shepherd's resume() records resume-last.json here; without it, it falls back to the Mac's real state folder.
    shepherdState: fs.mkdtempSync(path.join(os.tmpdir(), 'size-cap-shepherd-')),
    now: () => Date.now(),
    sleep: async () => {},
    sql: async () => [{ id: BIG, title: 'big', running: 1 }, { id: SMALL, title: 'small', running: 1 }],
    historySize: (id) => (id === BIG ? MAX_HISTORY_BYTES + 1 : 1000),
    history: () => ({ lines: MID, mtime: Date.now() }),
    heldBack: (l) => held.push(...l),
  };
};

test('resumeAfter does not resume an over-cap session, even when named with --also, and records it', async () => {
  const d = mkDeps();
  d.send = async (id) => { d.sent.push(id); return { ok: true, reply: 'ok' }; };
  const lines = [];
  const before = await snapshot(d);
  const res = await resumeAfter({ before: before.map((s) => ({ ...s, state: 'busy' })), opts: { also: [BIG] }, startedAt: 0, restartedAt: 0, t: { grace: 0, concurrency: 1, delivery: 10, retry: 1, tries: 1 } }, d, (l) => lines.push(l)).catch(() => []);
  assert.ok(!d.sent.includes(BIG));
  assert.deepEqual(d.held.map((h) => h.id), [BIG]);
  assert.ok(lines.some((l) => /NOT resumed.*hand-off/.test(l)));
  void res;
});

test('resumeAfter hands off an over-cap session automatically when deps.handoff is supplied', async () => {
  const d = mkDeps();
  const handed = [];
  d.handoff = async (tg, why) => {
    handed.push({ id: tg.id, why });
    return { ok: true, successor_id: 'cccccccc-0000-4000-8000-000000000003', name: 'big (2)' };
  };
  const lines = [];
  const before = await snapshot(d);
  const res = await resumeAfter({ before: before.map((s) => ({ ...s, state: 'busy' })), opts: { also: [BIG], why: 'freeze' }, startedAt: 0, restartedAt: 0, t: { grace: 0, concurrency: 1, delivery: 10, retry: 1, tries: 1 } }, d, (l) => lines.push(l));
  assert.deepEqual(handed, [{ id: BIG, why: 'freeze' }]);
  assert.equal(d.held.length, 0);
  const bigRes = res.find((r) => r.id === BIG);
  assert.equal(bigRes.outcome, 'handed off');
  assert.equal(isDone(bigRes.outcome), true);
  assert.ok(lines.some((l) => /handed off to cccccccc "big \(2\)"/.test(l)));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(d.shepherdState, 'resume-last.json'), 'utf8')).resumed.sort(), ['bbbbbbbb-0000-4000-8000-000000000002', 'cccccccc-0000-4000-8000-000000000003']);
});

