import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const release = process.env.RELEASE_ROOT;
const root = process.env.PROOF_ROOT;
const version = JSON.parse(fs.readFileSync(path.join(release, 'package.json'))).version;
const { askedOf } = await import(pathToFileURL(path.join(release, 'src', 'asked.mjs')));
const now = Date.now();
const owner = { id: 'synthetic-owner', name: 'Ada', kind: 'human', trustLevel: 'family', externalIds: [{ provider: 'local', externalId: 'synthetic-owner' }] };
const receipts = [];
const put = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
};
const git = (dir, args, at = now) => execFileSync('git', ['-C', dir, '-c', 'user.name=Synthetic verifier', '-c', 'user.email=verifier@example.invalid', ...args], {
  encoding: 'utf8',
  env: { ...process.env, GIT_AUTHOR_DATE: new Date(at).toISOString(), GIT_COMMITTER_DATE: new Date(at).toISOString(), GIT_TERMINAL_PROMPT: '0' },
}).trim();
const entry = (words, parts) => `- **1 January 2027, 10:00am Seattle, Ada:** "${words}" (synthetic-message)\n${parts.map(p => `  - ${p}`).join('\n')}`;
const card = (words, parts, status = 'processing', steps = '') => `---\nstatus: ${status}\nupdated: '${new Date(now).toISOString()}'\n---\n\n## Asked for\n\n${entry(words, parts)}\n\n## Steps\n\n| Step | Depends on | Repo | State | Evidence |\n|---|---|---|---|---|\n${steps}\n`;
const seen = (name, report) => {
  const row = { version, case: name, syntheticIdentity: 'Ada / verifier / Home', report };
  receipts.push(row);
  console.log(JSON.stringify(row));
};

async function setup(name, text, seats = []) {
  const home = path.join(root, name), bundle = path.join(home, 'AgentBundles', 'verifier.ouro');
  const desk = path.join(bundle, 'desk'), origin = path.join(home, 'seat-origin');
  put(path.join(bundle, 'friends', 'owner.json'), owner);
  put(path.join(bundle, 'agent.json'), { desks: {} });
  put(path.join(desk, 'garden', 'shed', 'task.md'), text);
  fs.mkdirSync(origin);
  git(origin, ['init', '-q']);
  const tree = git(origin, ['write-tree']);
  for (let i = 0; i < seats.length; i++) {
    const seat = seats[i];
    const commit = git(origin, ['commit-tree', tree, '-m', JSON.stringify({
      seat: 'synthetic-desk/garden/shed', host: seat.host, lastActivityAt: new Date(now - seat.age).toISOString(),
    })]);
    git(origin, ['update-ref', `refs/seats/synthetic-${i}`, commit]);
  }
  git(desk, ['init', '-q']);
  git(desk, ['remote', 'add', 'origin', origin]);
  const db = path.join(bundle, 'state', 'ouro.db');
  fs.mkdirSync(path.dirname(db), { recursive: true });
  const frozen = { id: 'frozen-record', status: 'asked', origin: { friendId: owner.id }, words: 'obsolete request', steps: [{ step: 'obsolete part', done: false }], keptBy: 'garden/shed', createdAt: new Date(now - 86400000).toISOString(), updatedAt: new Date(now - 86400000).toISOString() };
  const sql = `create table obligations(body); create table scheduled_tasks(id,body); create table arc_records(kind,id,body); create table approvals(body); create table runtime_blobs(key,body); create table control_flags(name,value,changed_at_ms);
insert into obligations values('${JSON.stringify(frozen)}'); insert into runtime_blobs values('machine','"home"');`;
  execFileSync('/usr/bin/sqlite3', [db, sql]);
  const file = path.join(home, 'seen.json');
  return { home, desk, file, read: () => askedOf('verifier', file, { home, host: 'Home', now }) };
}

for (const [name, seats, parts] of [
  ['new-active-remote', [{ host: 'Cabin.local', age: 60000 }], ['[x] buy paint', '[ ] paint it']],
  ['new-active-local', [{ host: 'Home', age: 60000 }], ['[ ] paint it']],
  ['new-stale-remote', [{ host: 'Cabin', age: 11 * 60000 }], ['[ ] paint it']],
  ['new-missing-session', [], ['[ ] paint it']],
  ['multiple-parts', [{ host: 'Cabin', age: 60000 }], ['[ ] buy paint', '[ ] paint it']],
  ['no-parts', [{ host: 'Cabin', age: 60000 }], []],
]) {
  const fixture = await setup(name, card('paint the shed', parts), seats);
  const report = await fixture.read();
  seen(name, report);
  assert.deepEqual(report.asks.map(a => a.words), version === '0.6.330' ? ['obsolete request'] : ['paint the shed']);
  if (version !== '0.6.330') {
    assert.equal(report.others.length, name === 'new-active-remote' ? 1 : 0);
    if (name === 'new-active-local') assert.equal(report.asks[0].parts[0].who.now, true);
  }
}
const changing = await setup('changing-card', card('first request', ['[ ] paint it']));
seen('before-new-ask', await changing.read());
put(path.join(changing.desk, 'garden', 'shed', 'task.md'), card('second request', ['[ ] mend it']));
seen('after-new-ask', await changing.read());
put(path.join(changing.desk, 'garden', 'shed', 'task.md'), card('second request', ['[x] mend it'], 'done'));
const ended = await changing.read();
seen('after-completed-card', ended);
assert.equal(ended.asks.length, version === '0.6.330' ? 1 : 0);

if (version === '0.6.332' || version === '0.6.333') {
  const claimsRoot = path.join(root, 'fictional-claims');
  const repo = path.join(claimsRoot, 'synthetic-garden', 'work');
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-q']);
  const tree = git(repo, ['write-tree']);
  let tip;
  const claim = (subject, age = 0) => {
    tip = git(repo, ['commit-tree', tree, ...tip ? ['-p', tip] : [], '-m', subject], now - age);
    git(repo, ['update-ref', 'refs/ouro-claims/7', tip]);
  };
  const readerPath = path.join(release, 'src', 'issue-claims.mjs');
  const boxesOn = fs.existsSync(readerPath) ? (await import(pathToFileURL(readerPath))).boxesOn : null;
  for (const [name, subject, age, expectedBox] of [
    ['claim-current', 'Claimed by devbox-fictional-garden: building this now.', 60000, true],
    ['claim-stale', 'Claimed by devbox-fictional-garden: building this now.', 121 * 60000, false],
    ['claim-released', 'Released by devbox-fictional-garden: finished.', 0, false],
    ['claim-taken-by-mac', 'Taken over by mac-fictional from devbox-fictional-garden: lapsed.', 0, false],
    ['claim-handed-not-started', 'Claimed by devbox-fictional-garden: being handed to a worker, which has yet to say it has started.', 0, false],
    ['claim-with-local-work', 'Claim renewed by devbox-fictional-garden: still working.', 60000, true],
    ['claim-taken-by-box', 'Taken over by devbox-fictional-garden from mac-fictional: lapsed.', 60000, true],
    ['claim-notes-dont-renew', 'Claimed by devbox-fictional-garden: building this now.', 121 * 60000, false],
    ['claim-withdrawn', 'Claimed by devbox-fictional-garden: building this now.', 60000, false],
    ['claim-missing', null, 0, false],
    ['claim-no-part', 'Claimed by devbox-fictional-garden: building this now.', 60000, false],
  ]) {
    tip = undefined;
    if (subject) claim(subject, age);
    else git(repo, ['update-ref', '-d', 'refs/ouro-claims/7']);
    if (name === 'claim-notes-dont-renew') claim(`ouro-claim says ${tip}`);
    if (name === 'claim-withdrawn') claim(`ouro-claim withdraws ${tip}`);
    const completed = name === 'claim-no-part';
    const fixture = await setup(name, card('mend the gate', [completed ? '[x] hang it (`hinge`)' : '[ ] hang it (`hinge`)', '[ ] shut it'], 'processing',
      '| hinge | - | - | in review | https://github.com/synthetic-garden/work/pull/7 |'),
      name === 'claim-with-local-work' ? [{ host: 'Home', age: 60000 }] : []);
    const cache = fixture.file.replace(/\.json$/, '-claims.json');
    if (boxesOn && !completed) {
      await boxesOn(['synthetic-garden/work#7'], cache, { now, base: pathToFileURL(claimsRoot).href + '/' });
    }
    const report = await fixture.read();
    seen(name, report);
    assert.equal(report.others.some(o => o.name === 'a Dev Box'), version === '0.6.333' && expectedBox);
    if (name === 'claim-with-local-work') {
      const local = await setup('local-work-independent', card('paint it here', ['[ ] paint it']), [{ host: 'Home', age: 60000 }]);
      const localReport = await local.read();
      seen('local-work-preserved', localReport);
      assert.equal(localReport.asks[0].parts[0].who.now, true);
    }
  }
}
put(path.join(root, 'installed-receipts.json'), receipts);
