import './setup.mjs';
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { failureRecipients } from '../device/kvm-reports.mjs';

const runtime = process.env.OURO_REPORTS_PACKAGE;

test('supported setup grant records only the chosen recipient; real report reaches only its synthetic outbox', {
  skip: !runtime || process.platform === 'win32',
}, async () => {
  const require = createRequire(path.join(path.resolve(runtime), 'package.json'));
  const { runOuroCli } = require('./dist/heart/daemon/daemon-cli.js');
  const api = require('./dist/a2a/escalation-grants.js');
  const trust = require('./dist/a2a/operator-trust.js');
  const files = require('./dist/a2a/trusted-files.js');
  const { FileFriendStore, upsertAgentPeer } = require('@ouro.bot/friends');
  const { ready } = require('@ouro.bot/friends/a2a-client');
  const { loadOrMintA2AIdentityFile } = require('./dist/a2a/identity.js');
  const { startA2AServer } = require('./dist/a2a/server.js');
  const { reportFailureToolDefinition } = require('./dist/repertoire/tools-escalation.js');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'recipient-ouro-'));
  const home = path.join(directory, 'home');
  const root = path.join(home, 'AgentBundles', 'Clover.ouro');
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(directory, 'env.sh'), `export OURO_OPERATOR_TRUST_DIR='${path.join(home, 'trust')}'\n`);
  fs.writeFileSync(path.join(root, 'agent.json'), JSON.stringify({
    version: 1, enabled: true, provider: 'anthropic', senses: { cli: { enabled: true }, a2a: { enabled: true } },
    plugins: [{ id: 'housesitter', enabled: true }],
  }));
  const modules = path.join(home, '.ouro-cli', 'CurrentVersion', 'node_modules', '@ouro.bot');
  fs.mkdirSync(modules, { recursive: true });
  fs.symlinkSync(path.resolve(runtime), path.join(modules, 'cli'), 'dir');
  process.env.VITEST = '1';
  process.env.OURO_OPERATOR_TRUST_DIR = path.join(home, 'trust');
  files.overrideTrustedUidForTests(process.getuid());
  files.overrideTrustChainRootForTests(home);
  trust.overrideFchownForTests(() => {});
  const deny = () => { throw new Error('unexpected network or daemon operation'); };
  const fetch = globalThis.fetch;
  const network = mock.method(globalThis, 'fetch', (input, ...args) => {
    if (new URL(String(input)).hostname !== '127.0.0.1') return deny();
    return fetch(input, ...args);
  });
  let server;
  try {
    const store = new FileFriendStore(path.join(root, 'friends'));
    const sodium = await ready();
    const peers = [];
    for (const name of ['Cedar', 'Maple', 'Willow']) {
      const identityFile = path.join(directory, `${name}.json`);
      const identity = await loadOrMintA2AIdentityFile({ filePath: identityFile, sodium });
      const peer = await upsertAgentPeer(store, {
        name, agentId: identity.did, trustLevel: 'family',
        a2a: { did: identity.did, agentId: identity.did, endpointUrl: 'https://recipient.invalid/a2a' },
      });
      await store.put(peer.id, { ...peer, admissionState: 'active' });
      peers.push({ ...peer, identity, identityFile });
    }
    const agentIdentity = await loadOrMintA2AIdentityFile({ filePath: path.join(directory, 'Clover.json'), sodium });
    const written = [];
    const deps = {
      bundlesRoot: path.dirname(root), isRoot: () => true, ownA2ADid: () => agentIdentity.did,
      now: () => Date.parse('2026-12-29T12:00:00Z'), socketPath: path.join(home, 'no-socket'),
      sendCommand: deny, startDaemonProcess: deny, writeStdout: (text) => written.push(text), checkSocketAlive: deny,
      cleanupStaleSocket: deny, fallbackPendingMessage: deny,
    };
    const list = ['a2a', 'escalation', 'list', '--agent', 'Clover'];
    assert.equal(await runOuroCli(list, deps), 'no escalation grants');
    assert.deepEqual(await failureRecipients({ home }), { state: 'missing' });
    const grantFile = api.escalationGrantsPath(root);
    // Absent, unanswered and declined choices do not run a grant or manufacture a file.
    assert.equal(fs.existsSync(grantFile), false);
    for (const [id, did] of [['not-a-friend', 'did:key:zSyntheticCedar'], [peers[0].id, 'did:key:zWrong']]) {
      await assert.rejects(runOuroCli(['a2a', 'escalation', 'grant', '--agent', 'Clover', '--friend', id, '--did', did], deps));
      assert.equal(fs.existsSync(grantFile), false);
    }
    const chosen = peers[1];
    const command = ['a2a', 'escalation', 'grant', '--agent', 'Clover', '--friend', chosen.id, '--did', chosen.identity.did, '--source', 'owner chose failure-report recipient'];
    assert.match(await runOuroCli(command, deps), /granted escalation: Maple/);
    assert.deepEqual(Object.keys(api.readEscalationGrants(root)), [chosen.id]);
    const saved = fs.readFileSync(grantFile, 'utf8');
    assert.match(await runOuroCli(list, deps), /owner chose failure-report recipient/);
    assert.match(await runOuroCli(command, deps), /no change/);
    assert.equal(fs.readFileSync(grantFile, 'utf8'), saved);
    delete process.env.OURO_OPERATOR_TRUST_DIR;
    const writes = ['writeFileSync', 'appendFileSync', 'mkdirSync', 'renameSync', 'chmodSync', 'chownSync'];
    const guards = writes.map((name) => mock.method(fs, name, deny));
    try {
      assert.deepEqual(await failureRecipients({ home }), { state: 'configured', count: 1 });
      for (const guard of guards) assert.equal(guard.mock.callCount(), 0);
    }
    finally { for (const guard of guards) guard.mock.restore(); }
    assert.equal(fs.readFileSync(grantFile, 'utf8'), saved);
    process.env.OURO_OPERATOR_TRUST_DIR = path.join(home, 'trust');
    server = await startA2AServer({
      agentName: 'Clover', agentRoot: root, host: '127.0.0.1', port: 0, identity: agentIdentity, turnRunner: deny,
    });
    const card = new URL('/.well-known/agent-card.json', server.url).href;
    const filed = JSON.parse(await reportFailureToolDefinition.handler({
      owner_words: 'TEST: check the fictional garden sensor', tried: 'synthetic sensor read', error: 'TEST: fictional sensor unavailable', severity: 'low',
    }, { agentRoot: root }));
    assert.equal(filed.filed, true);
    assert.equal(filed.recipients, 1);
    for (const peer of peers) {
      const received = JSON.parse(await runOuroCli([
        'a2a', 'outbox', 'list', '--to', card, '--identity-file', peer.identityFile, '--json',
      ], deps)).entries;
      assert.equal(received.length, peer.id === chosen.id ? 1 : 0);
      if (received.length) assert.equal(received[0].meta.reportId, filed.reportId);
    }
    delete process.env.OURO_OPERATOR_TRUST_DIR;
    fs.writeFileSync(grantFile, '{');
    assert.deepEqual(await failureRecipients({ home }), { state: 'untrusted' });
    for (const entries of [
      { broken: { scope: 'escalation' } },
      { ...JSON.parse(saved).grants, broken: { scope: 'escalation' } },
    ]) {
      const malformed = JSON.stringify({ schemaVersion: 1, grants: entries });
      fs.writeFileSync(grantFile, malformed);
      assert.deepEqual(await failureRecipients({ home }), { state: 'malformed' });
      assert.equal(fs.readFileSync(grantFile, 'utf8'), malformed);
    }
    fs.writeFileSync(grantFile, saved);
    fs.chmodSync(grantFile, 0o000);
    assert.deepEqual(await failureRecipients({ home }), { state: 'untrusted' });
    fs.chmodSync(grantFile, 0o600);
    assert.equal(fs.readFileSync(grantFile, 'utf8'), saved);
    fs.writeFileSync(path.join(directory, 'env.sh'), '');
    trust.overrideTrustRootForTests(path.join(home, 'default-trust'));
    assert.deepEqual(await failureRecipients({ home }), { state: 'missing' });
    await runOuroCli(command, deps);
    assert.deepEqual(await failureRecipients({ home }), { state: 'configured', count: 1 });
    assert.ok(written.length > 0);
    console.log('Synthetic acceptance: owner chose Maple; Maple authenticated and read the TEST report via supported A2A outbox CLI; Cedar and Willow read zero; Doctor wrote nothing.');
  } finally {
    if (server) await server.close();
    network.mock.restore();
    files.overrideTrustedUidForTests(undefined);
    files.overrideTrustChainRootForTests(undefined);
    trust.overrideFchownForTests(undefined);
    trust.overrideTrustRootForTests(undefined);
    delete process.env.VITEST;
    delete process.env.OURO_OPERATOR_TRUST_DIR;
  }
});
