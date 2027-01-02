import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { boxesOn, boxSince } from '../src/issue-claims.mjs';

const NOW = Date.parse('2026-12-29T18:00:00Z'), MIN = 60000, BOX = 'devbox-garden-7-r1';

test('a claim stands until it is released, withdrawn or taken over, and only by a Dev Box that has started', () => {
  const held = (...said) => boxSince(said.map((s, i) => `${'abc'[i]}1 ${100 - i} ${s}\n`).join(''));
  assert.equal(held(`Claimed by ${BOX}: building this now.`), 100000);
  assert.equal(held('ouro-claim says b1', `Claim renewed by ${BOX}: still on it.`), 99000, 'new notes are no renewal');
  assert.equal(held('ouro-claim withdraws b1', `Claim renewed by ${BOX}: still on it.`, `Claimed by ${BOX}: on it.`), 98000);
  assert.equal(held('ouro-claim withdraws b1', `Claimed by ${BOX}: on it.`), null);
  assert.equal(held(`Released by ${BOX}: done.`, `Claimed by ${BOX}: on it.`), null);
  assert.equal(held(`Taken over by mac-7 from ${BOX}: lapsed.`, `Claimed by ${BOX}: on it.`), null);
  assert.equal(held(`Taken over by ${BOX} from mac-7: lapsed.`), 100000);
  assert.equal(held(`Claimed by ${BOX}: being handed to a worker, which has yet to say it has started.`), null);
  assert.equal(held(), null);
});

test('claims are read from the repository of the issue, seldom, and its last answer counts until the claim lapses', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claims-')), origin = path.join(dir, 'example', 'garden'), file = path.join(dir, 'asked-claims.json');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  t.mock.method(console, 'error', () => {});
  fs.mkdirSync(origin, { recursive: true });
  const git = (at, ...args) => execFileSync('git', ['-C', origin, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8', env: { ...process.env, GIT_COMMITTER_DATE: new Date(at).toISOString() } }).trim();
  git(NOW, 'init', '-q');
  const tree = git(NOW, 'write-tree');
  let tip = null;
  const claim = (said, at) => { tip = git(at, 'commit-tree', tree, ...tip ? ['-p', tip] : [], '-m', said); git(at, 'update-ref', 'refs/ouro-claims/7', tip); };
  const look = async (now) => [...await boxesOn(['example/garden#7', 'example/garden#8', 'example/away#1'], file, { now, base: `${dir}/` })];
  const held = (at) => [['example/garden#7', [{ host: 'a Dev Box', at }]]];
  claim(`Claimed by ${BOX}: on it.`, NOW - 30 * MIN);
  fs.mkdirSync(path.join(dir, 'asked-claims.git')); // as a cut-off start leaves it
  assert.deepEqual(await look(NOW), held(NOW), 'a repository that can not be read hides no other');
  claim(`Released by ${BOX}: done.`, NOW);
  assert.deepEqual(await look(NOW + MIN), held(NOW), 'not asked again yet');
  assert.deepEqual(await look(NOW + 3 * MIN), []);
  claim(`Claimed by ${BOX}: on it again.`, NOW + 4 * MIN);
  assert.deepEqual(await look(NOW + 6 * MIN), held(NOW + 6 * MIN));
  fs.renameSync(origin, `${origin}-gone`);
  assert.deepEqual(await look(NOW + 60 * MIN), held(NOW + 6 * MIN));
  assert.deepEqual(await look(NOW + 125 * MIN), []);
});
