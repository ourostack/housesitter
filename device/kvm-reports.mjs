import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

function trustEnvironment(home) {
  const lines = fs.readFileSync(path.join(home, '..', 'env.sh'), 'utf8').split(/\r?\n/);
  let root = '';
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (/^unset [A-Za-z_][A-Za-z_0-9]*$/.test(line)) {
      if (line === 'unset OURO_OPERATOR_TRUST_DIR') root = '';
      continue;
    }
    const assignment = /^(?:export )?([A-Za-z_][A-Za-z_0-9]*)=(.*)$/.exec(line);
    if (!assignment) throw new Error('environment requires shell execution');
    if (/[;|&`()<>\\]/.test(assignment[2])) throw new Error('environment requires shell execution');
    const value = assignment[2].replace(/^(['"])(.*)\1$/, '$2');
    if (/['"]/.test(value) || (value === assignment[2] && /\s/.test(value))) throw new Error('environment requires shell execution');
    if (value.replace(/\$[A-Za-z_][A-Za-z_0-9]*/g, '').includes('$')) throw new Error('environment requires shell execution');
    if (assignment[1] !== 'OURO_OPERATOR_TRUST_DIR') continue;
    if (!line.startsWith('export ')) throw new Error('trust root export state unknown');
    if (value && !/^\/[A-Za-z0-9_./-]+$/.test(value)) throw new Error('trust root requires shell execution');
    root = value;
  }
  return root;
}

// Use the KVM's installed Ouro, not another implementation of its grant rules.
export async function failureRecipients({ home = '/userdata/ouro/home', load } = {}) {
  const unknown = { state: 'unknown' };
  const prior = process.env.OURO_OPERATOR_TRUST_DIR;
  try {
    const bundles = path.join(home, 'AgentBundles');
    let entries;
    try { entries = fs.readdirSync(bundles, { withFileTypes: true }); }
    catch (e) { return e.code === 'ENOENT' ? { state: 'not-installed' } : unknown; }
    const agents = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.endsWith('.ouro')) continue;
      const root = path.join(bundles, entry.name);
      const config = JSON.parse(fs.readFileSync(path.join(root, 'agent.json'), 'utf8'));
      if (config.enabled !== false && config.plugins?.some((p) => p.id === 'housesitter' && p.enabled === true)) agents.push(root);
    }
    if (!agents.length) return { state: 'not-installed' };
    if (agents.length !== 1) return unknown;
    const root = agents[0];
    // Never source an operator's shell script in a read-only check.
    const trustRoot = trustEnvironment(home);
    if (trustRoot) process.env.OURO_OPERATOR_TRUST_DIR = trustRoot;
    else delete process.env.OURO_OPERATOR_TRUST_DIR;
    const require = createRequire(path.join(home, '.ouro-cli', 'CurrentVersion', 'package.json'));
    const api = load ? await load() : await import(pathToFileURL(require.resolve('@ouro.bot/cli/a2a/escalation-grants')).href);
    const view = api.viewEscalationGrants(root);
    if (view.state === 'missing') return { state: 'missing' };
    if (view.state === 'untrusted') return { state: 'untrusted' };
    if (view.state !== 'trusted') return unknown;
    if (view.ignored?.length) return { state: 'malformed' };
    // FileFriendStore's constructor creates directories and its reads can migrate records.
    // Supply only a strict read-only list to Ouro's recipient decision instead.
    const store = { listAll: async () => {
      const directory = path.join(root, 'friends');
      let names;
      try { names = fs.readdirSync(directory); }
      catch (e) { if (e.code === 'ENOENT') return []; throw e; }
      return names.filter((name) => name.endsWith('.json')).map((name) => {
        const friend = JSON.parse(fs.readFileSync(path.join(directory, name), 'utf8'));
        if (typeof friend?.id !== 'string' || `${friend.id}.json` !== name
            || typeof friend.trustLevel !== 'string' || typeof friend.admissionState !== 'string') throw new Error('unreadable friend');
        return friend;
      });
    } };
    const holders = await api.escalationHolders(root, store);
    return holders.length ? { state: 'configured', count: holders.length } : { state: 'empty' };
  } catch {
    // Diagnostics can contain private paths, friend records or settings.
    return unknown;
  } finally {
    if (prior === undefined) delete process.env.OURO_OPERATOR_TRUST_DIR;
    else process.env.OURO_OPERATOR_TRUST_DIR = prior;
  }
}
