// The optional agent lives under Ouro's HOME, not the root shell's. Send only
// release files, never local plugins, caches or settings from this controller.
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';

export const PLUGIN_COMMAND = 'python3 -IB - /userdata/ouro/home/.ouro-cli/plugins/housesitter';
const bundle = path.join(import.meta.dirname, '..', 'plugins/housesitter');
const release = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '../package.json'))).version;
const files = [
  '.claude-plugin/plugin.json', '.mcp.json', 'README.md', 'mcp/server.py', 'peer.py', 'watch.py',
  'skills/housesitter/SKILL.md', 'skills/set-up-a-mac/SKILL.md', 'skills/set-up-a-mac/setup-a-mac.example.json',
  'skills/set-up-a-mac/setup-screens.json',
];
const heartbeat = ['HOUSESITTER_FLEET_GIST', 'HOUSESITTER_MAC'];
const settingNames = (list) => Array.isArray(list) && list.every((key) => heartbeat.includes(key));
const version = (v) => typeof v === 'string' && /^\d+\.\d+\.\d+$/.test(v);

const unknown = (reason) => ({ state: 'unknown', installed: null, release, reason });
const deviceReasons = {
  busy: ['the plugins folder is busy', 'Let the other plugin update finish'],
  'manifest-missing': ['the plugin manifest is missing', 'Restore the plugin manifest on the KVM'],
  'manifest-invalid': ['the plugin manifest is invalid', 'Repair the plugin manifest on the KVM'],
  'plugin-unreadable': ['the plugin could not be read', 'Check the installation and its permissions on the KVM'],
};

const watcherNotes = {
  changing: () => 'its watcher starts the new code within minutes, once it has finished what it is doing',
  old: (name) => `its watcher still runs the code from before its last update. It normally changes over within 10 minutes of an update${name ? `. If this stays, run housesitter update-kvm ${name}` : ''}`,
  'by-hand': () => 'its watcher still runs the code from before its last update, and nothing on the KVM would start it again: end it and run /etc/init.d/S99housesitter-watch start there',
  unknown: (name) => `the KVM can't tell whether its watcher runs the new code${name ? `; housesitter update-kvm ${name} checks again` : ''}`,
};

async function askPlugin(ssh, input, update) {
  // A truncated script cannot run its final call. Never forward diagnostics
  // from the transport or parser: they can contain the KVM's settings.
  let r;
  try { r = await ssh(PLUGIN_COMMAND, input); }
  catch (e) { r = { status: e?.status ?? e?.code }; }
  if (r?.status !== 0) return { ...unknown('ssh'), sshStatus: Number.isInteger(r?.status) ? r.status : null };
  const unreadable = unknown('answer');
  try {
    const { state, installed, previous, missing, unresolved, fallback, problem, old_tools, watcher, reason } = JSON.parse(r.stdout);
    if (state === 'unknown') return typeof reason === 'string' && Object.hasOwn(deviceReasons, reason) ? unknown(reason) : unreadable;
    const old = { ...(Number.isInteger(old_tools) && old_tools > 0 ? { old_tools } : {}), ...(Object.hasOwn(watcherNotes, watcher) ? { watcher } : {}) };
    if (state === 'missing') return { state, installed: null, release };
    if (!['behind', 'current', 'newer'].includes(state) || !version(installed)
        || (state === 'current') !== (installed === release) || (previous && (!update || !version(previous) || state !== 'current'))) return unreadable;
    if (problem === 'settings') return { state, installed, release, problem, ...old };
    if (!settingNames(missing) || !settingNames(unresolved)) return unreadable;
    if (problem === 'fallback' && settingNames(fallback) && fallback.length) return { state, installed, release, missing, unresolved, problem, fallback, ...old };
    if (![undefined, 'update', 'changed', 'exchange'].includes(problem)) return unreadable;
    return { state, installed, release, missing, unresolved, ...(previous ? { previous } : {}), ...(problem ? { problem } : {}), ...old };
  } catch (e) {
    if (e instanceof SyntaxError || e instanceof TypeError) return unreadable;
    throw e;
  }
}

async function plugin(ssh, update) {
  if (!ssh) return unknown('access');
  let input;
  try {
    const script = fs.readFileSync(path.join(import.meta.dirname, '../device/kvm-plugin.py'), 'utf8');
    const payload = update ? Object.fromEntries(files.map((name) => [name, fs.readFileSync(path.join(bundle, name)).toString('base64')])) : {};
    input = `${script}\nmain(${JSON.stringify(release)}, ${JSON.stringify(payload)})\n`;
  } catch (e) {
    if (e?.code) return unknown('bundle');
    throw e;
  }
  const p = await askPlugin(ssh, input, update);
  if (['busy', 'answer'].includes(p.reason) || (p.reason === 'ssh' && [255, null].includes(p.sshStatus))) {
    // Re-entering the check is safe even if the first update completed: it only replaces an older release.
    await pause(500);
    return askPlugin(ssh, input, update);
  }
  return p;
}

export const readKvmPlugin = (ssh) => plugin(ssh, false);

const confirmFallback = 'Set the named keys explicitly in .mcp.json or remove their fallback to use the agent environment';

function unknownDetail(p) {
  if (p.reason === 'ssh') return [p.sshStatus === null ? 'SSH ended without an exit status' : `SSH exited ${p.sshStatus}`, 'Check KVM access'];
  if (p.reason === 'access') return ['checking needs KVM admin access', 'Use a controller with KVM admin access'];
  if (p.reason === 'bundle') return ['the bundled plugin files could not be read', 'Check the controller installation'];
  return Object.hasOwn(deviceReasons, p.reason) ? deviceReasons[p.reason] : ['the plugin answer could not be read', 'Check KVM access and the plugin manifest'];
}

export function pluginItem(p, name) {
  if (p.state === 'missing') return { dot: 'off', text: `Housesitter plugin: not installed · bundled ${p.release}` };
  if (p.state === 'unknown') {
    const [reason, action] = unknownDetail(p);
    return { dot: 'off', text: `Housesitter plugin: installed version unknown · bundled ${p.release}; ${reason}${name ? `. ${action}, then run housesitter update-kvm ${name}` : ''}` };
  }
  const note = [];
  if (p.problem === 'settings') note.push('cannot read .mcp.json');
  if (p.missing?.length) note.push(`missing or empty in .mcp.json: ${p.missing.join(', ')}`);
  if (p.fallback) note.push(`unconfirmed fallback in .mcp.json: ${p.fallback.join(', ')}`);
  const unresolved = p.unresolved?.filter((key) => !p.fallback?.includes(key));
  if (unresolved?.length) note.push(`check the agent environment for ${unresolved.join(', ')} (unverified)`);
  const what = p.previous ? `updated from ${p.previous} to ${p.installed}` : `${p.installed} installed (${p.state})`;
  const dot = p.state === 'behind' || note.length || p.watcher ? 'warn' : 'ok';
  if (name && p.fallback) note.push(confirmFallback);
  if (name && p.problem === 'settings') note.push('repair .mcp.json on the KVM');
  if (name && p.state === 'behind') note.push(`update with housesitter update-kvm ${name}`);
  if (p.old_tools) note.push(`${p.old_tools} running ${p.old_tools === 1 ? 'tool still uses' : 'tools still use'} the code from before its last update, until the KVM's agent starts ${p.old_tools === 1 ? 'it' : 'them'} again`);
  else if (p.previous) note.push("agent tools use the updated code at their next start");
  if (p.watcher) note.push(watcherNotes[p.watcher](name));
  return { dot, text: [`Housesitter plugin: ${what} · bundled ${p.release}`, ...note].join('; ') };
}

export const pluginProblem = (p) => p.state === 'unknown' || Boolean(p.problem) || p.state === 'behind';

export async function updateKvmPlugin({ name, deps, dryRun }) {
  if (dryRun) return { ok: true, detail: `would update an older Housesitter plugin to ${release} if installed` };
  const p = await plugin(deps.ssh, true);
  const { text } = pluginItem(p);
  if (pluginProblem(p)) {
    const why = p.state === 'unknown' ? `Could not confirm the update. ${unknownDetail(p)[1]}` : {
      settings: 'Repair the plugin settings',
      fallback: `Kept the old plugin. ${confirmFallback}`,
      changed: 'The plugin changed during the update. Finish those edits',
      exchange: 'The KVM could not swap plugin directories. Check filesystem support for atomic exchange',
      update: 'Could not stage the plugin. Check the installation, permissions and free space',
    }[p.problem] || 'Could not confirm the update. Check KVM access and the plugin manifest';
    return { ok: false, detail: `${text}. ${why}, then run housesitter update-kvm ${name}`, plugin: p };
  }
  return { ok: true, skipped: !p.previous, detail: text, plugin: p };
}
