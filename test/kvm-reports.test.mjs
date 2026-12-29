import './setup.mjs';
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { failureRecipients } from '../device/kvm-reports.mjs';
import { readKvmReports, REPORTS_COMMAND, reportsBlocked, reportsItem } from '../src/kvm-reports.mjs';
import { buildDoctor, renderDoctor } from '../src/doctor.mjs';

function kvm() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'recipient-'));
  const home = path.join(directory, 'home');
  const root = path.join(home, 'AgentBundles', 'Clover.ouro');
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(directory, 'env.sh'), '');
  fs.writeFileSync(path.join(root, 'agent.json'), JSON.stringify({ plugins: [{ id: 'housesitter', enabled: true }] }));
  return { home, root };
}

test('Doctor names a KVM with no recipient and distinguishes untrusted grants in every view', async () => {
  for (const state of ['missing', 'empty', 'untrusted', 'malformed', 'unknown', 'configured', 'not-installed']) {
    const expected = { state, ...(state === 'configured' ? { count: 1 } : {}) };
    const commands = [];
    const report = await readKvmReports(async (command, input) => {
      commands.push(command);
      assert.match(input, /failureRecipients/);
      assert.doesNotMatch(input, /setEscalationGrant|executeEscalationCommand/);
      return { status: 0, stdout: JSON.stringify({ ...expected, private: 'must not escape' }) };
    });
    assert.deepEqual(commands, [REPORTS_COMMAND]);
    assert.deepEqual(report, expected);
    const item = reportsItem(report, 'studio');
    const rendered = renderDoctor(buildDoctor({ name: 'studio', reports: report }), { color: false });
    if (state === 'not-installed') { assert.equal(item, null); continue; }
    assert.ok(rendered.includes(item.text));
    assert.match(item.text, /studio's KVM agent failure reports/);
    if (state === 'missing' || state === 'empty') assert.match(item.text, /nobody receives them.*Ask the owner.*docs\/agent-setup/);
    if (state === 'untrusted') assert.match(item.text, /unreadable, malformed or not trusted; not a missing choice/);
    if (state === 'configured') assert.match(item.text, /1 recipient configured; delivery not tested/);
    if (state === 'malformed') assert.match(item.text, /malformed entries.*coverage unknown.*Keep existing choices/);
    assert.equal(reportsBlocked(report), ['missing', 'empty', 'untrusted', 'malformed'].includes(state));
  }
  for (const stdout of ['', 'private malformed output', '{"state":"configured","count":0}', '{"state":"new-state"}']) {
    assert.deepEqual(await readKvmReports(async () => ({ status: 0, stdout })), { state: 'unknown' });
  }
  assert.deepEqual(await readKvmReports(null), { state: 'unknown' });
  assert.deepEqual(await readKvmReports(async () => { throw new Error('private transport error'); }), { state: 'unknown' });
});

test('read-only observation uses installed Ouro rules and never opens a writable friend store', async () => {
  const { home, root } = kvm();
  const friends = path.join(root, 'friends');
  fs.mkdirSync(friends);
  fs.writeFileSync(path.join(friends, 'cedar.json'), JSON.stringify({ id: 'cedar', trustLevel: 'family', admissionState: 'active' }));
  const before = fs.readFileSync(path.join(friends, 'cedar.json'), 'utf8');
  const load = async () => ({
    viewEscalationGrants: (got) => { assert.equal(got, root); return { state: 'trusted' }; },
    escalationHolders: async (got, store) => {
      assert.equal(got, root);
      assert.deepEqual(Object.keys(store), ['listAll']);
      return store.listAll();
    },
  });
  const writes = ['writeFileSync', 'appendFileSync', 'mkdirSync', 'renameSync', 'chmodSync', 'chownSync'];
  const guards = writes.map((name) => mock.method(fs, name, () => { throw new Error(`unexpected write: ${name}`); }));
  try {
    assert.deepEqual(await failureRecipients({ home, load }), { state: 'configured', count: 1 });
    for (const guard of guards) assert.equal(guard.mock.callCount(), 0);
  }
  finally { for (const guard of guards) guard.mock.restore(); }
  assert.equal(fs.readFileSync(path.join(friends, 'cedar.json'), 'utf8'), before);
  fs.writeFileSync(path.join(friends, 'cedar.json'), '{');
  assert.deepEqual(await failureRecipients({ home, load }), { state: 'unknown' });
});

test('absent agents, absent grants, unreadable grants and unavailable runtime cannot imply consent', async () => {
  const { home, root } = kvm();
  for (const state of ['missing', 'untrusted']) {
    const load = async () => ({
      viewEscalationGrants: () => ({ state }),
      escalationHolders: () => { throw new Error('should not read friends'); },
    });
    assert.deepEqual(await failureRecipients({ home, load }), { state });
  }
  assert.deepEqual(await failureRecipients({ home, load: async () => { throw new Error('runtime unsupported'); } }), { state: 'unknown' });
  const load = async () => ({ viewEscalationGrants: () => ({ state: 'trusted' }), escalationHolders: async () => [] });
  assert.deepEqual(await failureRecipients({ home, load }), { state: 'empty' });
  for (const grants of [{}, { cedar: {} }]) {
    assert.deepEqual(await failureRecipients({ home, load: async () => ({
      viewEscalationGrants: () => ({ state: 'trusted', grants, ignored: ['maple'] }),
    }) }), { state: 'malformed' });
  }
  fs.writeFileSync(path.join(root, 'agent.json'), JSON.stringify({ plugins: [] }));
  assert.deepEqual(await failureRecipients({ home, load }), { state: 'not-installed' });
  fs.writeFileSync(path.join(root, 'agent.json'), '{');
  assert.deepEqual(await failureRecipients({ home, load }), { state: 'unknown' });
});

test('Doctor reads the configured trust environment without executing shell commands or assuming a root', async () => {
  const { home } = kvm();
  const env = path.join(home, '..', 'env.sh');
  const load = async () => ({
    viewEscalationGrants: () => ({ state: process.env.OURO_OPERATOR_TRUST_DIR === '/synthetic/trust' ? 'missing' : 'untrusted' }),
  });
  for (const line of ['export OURO_OPERATOR_TRUST_DIR=/synthetic/trust', 'export OURO_OPERATOR_TRUST_DIR="/synthetic/trust"']) {
    fs.writeFileSync(env, `${line}\n`);
    assert.deepEqual(await failureRecipients({ home, load }), { state: 'missing' });
  }
  for (const line of ['OURO_OPERATOR_TRUST_DIR=/synthetic/trust', '. /some/other/environment', 'export OURO_OPERATOR_TRUST_DIR="$HOME/trust"', 'if true; then export OURO_OPERATOR_TRUST_DIR=/synthetic/trust; fi',
    'export HOME=/unused OURO_OPERATOR_TRUST_DIR=/synthetic/trust', 'export HOME=/unused; export OURO_OPERATOR_TRUST_DIR=/synthetic/trust',
    'export OURO_OPERATOR_TRUST_DIR=\nOTHER=${OURO_OPERATOR_TRUST_DIR:=/synthetic/trust}']) {
    fs.writeFileSync(env, `${line}\n`);
    const before = process.env.OURO_OPERATOR_TRUST_DIR;
    const noLoad = mock.fn(() => { throw new Error('must not load grant API'); });
    assert.deepEqual(await failureRecipients({ home, load: noLoad }), { state: 'unknown' });
    assert.equal(noLoad.mock.callCount(), 0);
    assert.equal(process.env.OURO_OPERATOR_TRUST_DIR, before);
  }
  fs.unlinkSync(env);
  assert.deepEqual(await failureRecipients({ home, load }), { state: 'unknown' });
});
