// The optional agent lives under Ouro's HOME, not the root shell's. Send only
// release files, never local plugins, caches or settings from this controller.
import fs from 'node:fs';
import path from 'node:path';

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

async function plugin(ssh, update) {
  const unknown = { state: 'unknown', installed: null, release };
  if (!ssh) return unknown;
  // A truncated script cannot run its final call. Never forward diagnostics
  // from the transport or parser: they can contain the KVM's settings.
  try {
    const script = fs.readFileSync(path.join(import.meta.dirname, '../device/kvm-plugin.py'), 'utf8');
    const payload = update ? Object.fromEntries(files.map((name) => [name, fs.readFileSync(path.join(bundle, name)).toString('base64')])) : {};
    const r = await ssh(PLUGIN_COMMAND, `${script}\nmain(${JSON.stringify(release)}, ${JSON.stringify(payload)})\n`);
    if (r.status !== 0) return unknown;
    const { state, installed, previous, missing, unresolved, fallback, problem, old_tools } = JSON.parse(r.stdout);
    const old = Number.isInteger(old_tools) && old_tools > 0 ? { old_tools } : {};
    if (state === 'missing') return { state, installed: null, release };
    if (!['behind', 'current', 'newer'].includes(state) || !version(installed)
        || (state === 'current') !== (installed === release) || (previous && (!update || !version(previous) || state !== 'current'))) return unknown;
    if (problem === 'settings') return { state, installed, release, problem, ...old };
    if (!settingNames(missing) || !settingNames(unresolved)) return unknown;
    if (problem === 'fallback' && settingNames(fallback) && fallback.length) return { state, installed, release, missing, unresolved, problem, fallback, ...old };
    if (![undefined, 'update', 'changed', 'exchange'].includes(problem)) return unknown;
    return { state, installed, release, missing, unresolved, ...(previous ? { previous } : {}), ...(problem ? { problem } : {}), ...old };
  } catch { return unknown; }
}

export const readKvmPlugin = (ssh) => plugin(ssh, false);

const confirmFallback = 'Set the named keys explicitly in .mcp.json or remove their fallback to use the agent environment';

export function pluginItem(p, name) {
  if (p.state === 'missing') return { dot: 'off', text: `Housesitter plugin: not installed · bundled ${p.release}` };
  if (p.state === 'unknown') return { dot: 'off', text: `Housesitter plugin: installed version unknown · bundled ${p.release}${name ? '; check the manifest from a controller with KVM admin access' : ''}` };
  const note = [];
  if (p.problem === 'settings') note.push('cannot read .mcp.json');
  if (p.missing?.length) note.push(`missing or empty in .mcp.json: ${p.missing.join(', ')}`);
  if (p.fallback) note.push(`unconfirmed fallback in .mcp.json: ${p.fallback.join(', ')}`);
  const unresolved = p.unresolved?.filter((key) => !p.fallback?.includes(key));
  if (unresolved?.length) note.push(`check the agent environment for ${unresolved.join(', ')} (unverified)`);
  const what = p.previous ? `updated from ${p.previous} to ${p.installed}` : `${p.installed} installed (${p.state})`;
  const dot = p.state === 'behind' || note.length ? 'warn' : 'ok';
  if (name && p.fallback) note.push(confirmFallback);
  if (name && p.problem === 'settings') note.push('repair .mcp.json on the KVM');
  if (name && p.state === 'behind') note.push(`update with housesitter update-kvm ${name}`);
  if (p.old_tools) note.push(`${p.old_tools} running ${p.old_tools === 1 ? 'tool still uses' : 'tools still use'} the code from before its last update, until the KVM's agent starts ${p.old_tools === 1 ? 'it' : 'them'} again`);
  else if (p.previous) note.push("agent tools use the updated code at their next start");
  return { dot, text: [`Housesitter plugin: ${what} · bundled ${p.release}`, ...note].join('; ') };
}

export const pluginProblem = (p) => p.state === 'unknown' || Boolean(p.problem) || p.state === 'behind';

export async function updateKvmPlugin({ name, deps, dryRun }) {
  if (dryRun) return { ok: true, detail: `would update an older Housesitter plugin to ${release} if installed` };
  const p = await plugin(deps.ssh, true);
  const { text } = pluginItem(p);
  if (pluginProblem(p)) {
    const why = {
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
