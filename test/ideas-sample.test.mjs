import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { ideasSample } from '../scripts/ideas-sample.mjs';

test('the synthetic Ideas contract records unsent words only after an explicit send and keeps retries singular', async t => {
  const server = ideasSample().listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (path, init) => fetch(base + path, init);
  const page = await (await call('/v1/boards/rehearsal')).json();
  assert.deepEqual(page.yours, []);
  const draft = { id: 'synthetic-idea', words: 'Make checking a pretend Mac easier' };
  const send = { method: 'POST', body: JSON.stringify(draft) };
  assert.deepEqual(await (await call('/v1/boards/rehearsal/ideas', send)).json(),
    await (await call('/v1/boards/rehearsal/ideas', send)).json());
  assert.equal((await (await call('/v1/boards/rehearsal')).json()).yours.length, 1);
  const requests = await (await call('/sample/requests')).json();
  assert.equal(requests[0].body, null);
  assert.deepEqual(requests[1].body, draft);
  assert.equal((await call('/v1/boards/rehearsal/find?words=UNSENT-SYNTHETIC-DRAFT')).status, 404);
  const searched = await (await call('/sample/requests')).json();
  assert.equal(searched.at(-1).query.words, 'UNSENT-SYNTHETIC-DRAFT');
  await call('/sample/reset?fail');
  assert.equal((await call('/v1/boards/rehearsal')).status, 503);
  assert.equal((await call('/v1/boards/housesitter')).status, 404);
});
