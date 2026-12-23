// `housesitter fleet check-in`: this Mac tells every KVM on the tailnet that it's here, so it is on the fleet page they
// serve (device/page.py), KVM of its own or not. The KVMs are found through Tailscale, by their tag; nothing lists them.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { problems } from './fleet.mjs';

export const PAGE_PORT = 8443; // HTTPS_PORT in device/page.py; the KVM's own web page keeps 443
export const TAG = 'tag:kvm';
const TAILSCALE = ['/usr/local/bin/tailscale', '/opt/homebrew/bin/tailscale', '/Applications/Tailscale.app/Contents/MacOS/Tailscale'];

export function tailnetStatus(run = spawnSync) {
  for (const bin of TAILSCALE.filter((f) => fs.existsSync(f))) {
    const r = run(bin, ['status', '--json'], { encoding: 'utf8', timeout: 10000, maxBuffer: 1 << 26 });
    if (r.status === 0) return JSON.parse(r.stdout);
  }
  throw new Error('Tailscale is not answering on this Mac. Open Tailscale and sign in');
}

/** The tailnet's KVMs, as this Mac sees them: { kvm: its address, online }. */
export const kvmsOf = (status) => Object.values(status.Peer || {}).filter((p) => p.Tags?.includes(TAG)).map((p) => ({ kvm: p.DNSName.replace(/\.$/, ''), online: !!p.Online })).sort((a, b) => a.kvm.localeCompare(b.kvm));

/** What each KVM's page says of its own Mac: { kvm, online, mac }, with mac null where no page answers. A KVM reaches no
 *  other device, so the Macs carry this from one to the next: that is how a KVM that joins the tailnet gets on every page. */
export async function heardFrom(kvms, { fetchFn = fetch } = {}) {
  return Promise.all(kvms.map(async (k) => {
    if (!k.online) return { ...k, mac: null };
    try { return { ...k, mac: (await (await fetchFn(`https://${k.kvm}:${PAGE_PORT}/api/macs`, { signal: AbortSignal.timeout(20000) })).json()).own ?? null }; } catch { return { ...k, mac: null }; }
  }));
}

/** Whose tailnet sign-in this Mac has, or null on a tagged one: the person who may control a KVM from their phone. */
export const ownerOf = (status) => { const u = status.User?.[status.Self?.UserID]; return status.Self?.Tags?.length ? null : u?.LoginName || null; };

/** What this Mac says about itself; `fleet` is the config's own words for it. */
export function record({ fleet = {}, hostname = os.hostname(), freeGb, sleeps = false, gone = false }) {
  return { name: fleet.name || hostname.replace(/\.local$/, ''), kind: fleet.kind || null, agent: fleet.agent || null, sleeps, gone, problems: problems({ disk: { free_gb: freeGb } }) };
}

/** A laptop that is let sleep goes silent for good reasons; any other Mac's silence is something to look at. */
export function maySleep(run = spawnSync) {
  const pmset = (...args) => run('/usr/bin/pmset', ['-g', ...args], { encoding: 'utf8', timeout: 5000 }).stdout || '';
  return /InternalBattery/.test(pmset('batt')) && !/SleepDisabled\s+1/.test(pmset());
}

export const diskFreeGb = (dir = os.homedir()) => { const s = fs.statfsSync(dir); return Math.round((s.bavail * s.bsize) / 1e9); };

/** Tells each KVM that is online; one row each: { kvm, ok, why }. One that fails never keeps the others from hearing. */
export async function checkIn(rec, kvms, { fetchFn = fetch } = {}) {
  return Promise.all(kvms.filter((k) => k.online).map(async ({ kvm }) => {
    try {
      const r = await fetchFn(`https://${kvm}:${PAGE_PORT}/api/check-in`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...rec, kvms }), signal: AbortSignal.timeout(20000) });
      return r.ok ? { kvm, ok: true } : { kvm, ok: false, why: (await r.json().catch(() => ({}))).error || `HTTP ${r.status}` };
    } catch (e) { return { kvm, ok: false, why: e.cause?.code || e.message }; }
  }));
}
