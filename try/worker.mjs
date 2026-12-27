// Runs a released push/worker.mjs unchanged in Cloudflare's own runtime, by the real clock, with made-up phones and Macs and a stand-in for Apple.
import { Miniflare, Response } from 'miniflare';
import crypto from 'node:crypto';
const [scriptPath] = process.argv.slice(2), T0 = Date.now(), min = () => ((Date.now() - T0) / 60000);
const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
const heard = {}; // device token -> what Apple's stand-in was sent
const mf = new Miniflare({
  modules: true, scriptPath, modulesRoot: '/', compatibilityDate: '2026-12-01',
  bindings: { SEAL: 'made up', APNS_KEY_ID: 'K', APNS_TEAM_ID: 'T', APNS_KEY_P8: privateKey.export({ type: 'pkcs8', format: 'pem' }) },
  durableObjects: { HOUSES: { className: 'House', useSQLite: true } },
  outboundService: async (req) => {
    const token = new URL(req.url).pathname.split('/').at(-1), b = await req.json();
    (heard[token] ??= []).push({ at: +min().toFixed(1), title: b.aps.alert.title });
    return new Response(null, { status: 200 });
  },
});
const hex = (n) => crypto.randomBytes(n).toString('hex');
// Each: when the KVM checks in, and what each Mac says at that minute: true ready, false agent down, null silent, 'gone' retired.
const always = () => true, between = (a, b) => (m) => m >= a && m < b;
const out = between(3, 12), all = between(3, 21), short = between(3, 6), gap = between(3, 13);
const S = {
  '1 both Macs stop at 3, back at 12': { kvm: always, macs: [(m) => (out(m) ? null : true), (m) => (out(m) ? null : true)] },
  '1b both stop, only one comes back': { kvm: always, macs: [(m) => (out(m) ? null : true), (m) => (m >= 3 ? null : true)] },
  '1c one stops at 3, the other at 7': { kvm: always, macs: [(m) => (m >= 3 ? null : true), (m) => (m >= 7 ? null : true)] },
  '2 both agents down at 3, back at 12': { kvm: always, macs: [(m) => !out(m), (m) => !out(m)] },
  '2b one Mac stops, the other agent is down': { kvm: always, macs: [(m) => (out(m) ? null : true), (m) => !out(m)] },
  '3 one Mac stops for good': { kvm: always, macs: [(m) => (m >= 3 ? null : true), always] },
  '3b one agent down for good': { kvm: always, macs: [(m) => m < 3, always] },
  '4 the whole house stops at 3, back at 21': { kvm: (m) => !all(m), macs: [(m) => (all(m) ? null : true), (m) => (all(m) ? null : true)] },
  '4b house out 10 min, KVM back 3 min before the Macs': { kvm: (m) => !gap(m), macs: [(m) => (between(3, 16)(m) ? null : true), (m) => (between(3, 16)(m) ? null : true)] },
  '5 an agent on one Mac only, stops at 3': { kvm: always, macs: [(m) => (out(m) ? null : true)] },
  '6 both restart, 3 min away': { kvm: always, macs: [(m) => (short(m) ? null : true), (m) => (short(m) ? null : true)] },
  '7 both retired on purpose at 3': { kvm: always, macs: [(m) => (m < 3 ? true : m < 4 ? 'gone' : null), (m) => (m < 3 ? true : m < 4 ? 'gone' : null)] },
};
const post = async (path, body) => (await mf.dispatchFetch(`http://worker${path}`, { method: 'POST', ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}) })).status;
const runs = await Promise.all(Object.entries(S).map(async ([name, s]) => {
  const token = hex(32), { address } = await (await mf.dispatchFetch('http://worker/phones', { method: 'POST', body: JSON.stringify({ token }) })).json();
  const sealed = address.split('/').at(-1), hash = crypto.createHash('sha256').update(sealed).digest('hex'), agent = hex(16);
  return { name, token, sealed, hash, agent, kvm: s.kvm, macs: s.macs.map((says) => { const copy = hex(16); return { says, copy, proof: crypto.createHmac('sha256', sealed).update(`agent:${copy}`).digest('hex') }; }), statuses: {} };
}));
const count = (r, s) => { r.statuses[s] = (r.statuses[s] || 0) + 1; };
for (let m = 0; m <= 26; m++) {
  await Promise.all(runs.map(async (r) => {
    if (r.kvm(m)) count(r, `kvm ${await post(`/here/${r.sealed}`)}`);
    for (const { says, copy, proof } of r.macs) { const v = says(m); if (v !== null) count(r, `mac ${await post(`/here/${r.hash}`, { agent: r.agent, copy, proof, ...(v === 'gone' ? { gone: true } : { ready: v }) })}`); }
  }));
  await new Promise((go) => setTimeout(go, Math.max(0, T0 + (m + 1) * 60000 - Date.now())));
}
for (const r of runs) console.log(`RESULT ${r.name} | ${(heard[r.token] ?? []).map((x) => `${x.at} min: ${x.title}`).join('; ') || 'nothing sent'} | ${JSON.stringify(r.statuses)}`);
await mf.dispose();
