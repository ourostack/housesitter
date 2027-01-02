import './setup.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { cardSessions } from '../src/card-sessions.mjs';

const MIN = 60000, NOW = Date.now();

test('a card has a session from when another Mac says so until that one ends or falls silent', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-sessions-')), file = path.join(dir, 'seen.json');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  t.mock.method(console, 'error', () => {});
  const [origin, desk, other] = ['origin.git', 'desk', 'other'].map((d) => path.join(dir, d));
  const git = (cwd, ...args) => {
    const r = spawnSync('git', ['-C', cwd, '-c', 'user.name=Ada', '-c', 'user.email=ada@example.com', ...args], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git(dir, 'init', '-q', '--bare', origin);
  for (const clone of [desk, other]) git(dir, 'clone', '-q', origin, clone);
  const tree = git(other, 'hash-object', '-t', 'tree', '-w', '/dev/null'), ref = (n) => `refs/seats/${String(n).repeat(64)}`;
  const sit = (n, said) => git(other, 'push', '-q', '-f', 'origin', `${git(other, 'commit-tree', tree, '-m', typeof said === 'string' ? said : JSON.stringify(said))}:${ref(n)}`);
  const seat = (name, ago, more) => ({ seat: name, session: 's', lastActivityAt: new Date(NOW - ago).toISOString(), ...more });
  const sessions = (now = NOW) => cardSessions([desk, desk, path.join(dir, 'no desk')], file, { now });
  const look = async (now) => [...(await sessions(now)).keys()].sort();

  assert.deepEqual(await look(), []);
  sit(1, seat('home/garden/shed', MIN));
  sit(2, seat('home/garden/fence', 11 * MIN));
  sit(3, seat('home/garden/pond', MIN, { unfinished: true }));
  sit(4, seat('example/garden#7', MIN));
  sit(5, 'not a record');
  git(desk, 'commit', '-q', '--allow-empty', '-m', 'a card');
  const trace = path.join(dir, 'trace');
  process.env.GIT_TRACE_PACKET = trace;
  t.after(() => { delete process.env.GIT_TRACE_PACKET; });
  assert.deepEqual(await look(), ['example/garden#7', 'garden/shed'], 'not one that fell silent, was cut off or says nothing');
  delete process.env.GIT_TRACE_PACKET;
  const sent = fs.readFileSync(trace, 'utf8');
  assert.match(sent, /want [0-9a-f]{40}/);
  assert.doesNotMatch(sent, /have [0-9a-f]{40}/, 'a busy Mac has no time to go through the whole desk for it');
  git(other, 'push', '-q', 'origin', `:${ref(4)}`);
  sit(2, seat('home/garden/fence', 0, { host: 'cabin.local' }));
  assert.deepEqual(await look(), ['garden/fence', 'garden/shed'], 'it showed itself again');
  assert.deepEqual([...await sessions()].sort(), [['garden/fence', [{ host: 'cabin.local', at: NOW }]], ['garden/shed', [{ host: null, at: NOW - MIN }]]], 'and on which machine');
  git(other, 'push', '-q', 'origin', `:${ref(1)}`);
  assert.deepEqual(await look(), ['garden/fence'], 'its session ended');

  fs.renameSync(origin, `${origin}.away`);
  assert.deepEqual(await look(NOW + 5 * MIN), ['garden/fence'], 'no answer is not the same as none');
  assert.deepEqual(await look(NOW + 11 * MIN), [], 'an old answer runs out');
});
