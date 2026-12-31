// Stages outages of a made-up agent on a made-up phone, with a release's own Mac code and its own Worker.
// Usage: node outage.mjs <checkout> <version>
import { createHash, createHmac, generateKeyPairSync, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Miniflare } from 'miniflare';
const [dir, version] = process.argv.slice(2);
const { agentReport, stillHere } = await import(pathToFileURL(path.resolve(dir, 'src/check-in.mjs')));
const start = Date.now(), minute = () => (Date.now() - start) / 60000, clock = () => minute().toFixed(1).padStart(5);
const P8 = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' });
const BREAK = 3, MEND = 22, END = 26;
const status = (over = {}) => JSON.stringify({ data: { agent: 'pip', daemon_running: true, ready: true, can_answer: true, status: 'ready', ...over } });
const sendings = []; // what reached the stand-in for Apple

function mac(name, { never = false, stop, mend, want }) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'outage-')), bin = path.join(home, '.local/bin/ouro-v2'), said = path.join(home, 'status.json');
  fs.mkdirSync(path.join(home, 'AgentBundles/pip.ouro'), { recursive: true });
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  const install = () => fs.writeFileSync(bin, `#!/bin/sh\n[ "$1 $2 $3 $4" = "status --agent pip --json" ] || exit 2\ncat '${said}'\n`, { mode: 0o755 });
  fs.writeFileSync(said, status());
  if (!never) install();
  return { name, want, home, token: randomBytes(32).toString('hex'), log: [], held: null, stop: () => stop?.({ bin, said }), mend: () => mend?.({ bin, said, install }), silent: false };
}
const daemon = { stop: ({ said }) => fs.writeFileSync(said, status({ daemon_running: false, ready: false, can_answer: null, status: 'stopped' })), mend: ({ said }) => fs.writeFileSync(said, status()) };
const gone = { stop: ({ bin }) => fs.rmSync(bin), mend: ({ install }) => install() };
const unclear = { stop: ({ said }) => fs.writeFileSync(said, 'not json'), mend: daemon.mend };
const pair = ['unavailable', 'available'];
const knowsGone = agentReport.length > 0 && /answered on this Mac before/.test(agentReport.toString());
const cases = () => [
  mac('daemon stopped', { ...daemon, want: pair }),
  mac('ouro-v2 gone', { ...gone, want: knowsGone ? pair : [] }),
  mac('ouro-v2 gone, never answered', { never: true, want: [] }),
  mac('ready all along', { want: [] }),
  mac("couldn't find out", { ...unclear, want: [] }),
  Object.assign(mac('Mac goes silent', { want: [] }), { goesSilent: true }),
];

const worlds = [];
for (const notices of ['off', 'on']) {
  const mf = new Miniflare({
    modules: true, scriptPath: path.resolve(dir, 'push/worker.mjs'), compatibilityDate: '2026-12-01',
    durableObjects: { HOUSES: { className: 'House', useSQLite: true } },
    bindings: { AGENT_NOTICES: notices, SEAL: 'made up', APNS_KEY_P8: P8, APNS_KEY_ID: 'MADEUP', APNS_TEAM_ID: 'MADEUP' },
    outboundService: async (request) => {
      const url = new URL(request.url);
      if (url.hostname !== 'api.push.apple.com') return new Response('no', { status: 599 });
      const { aps } = await request.json();
      sendings.push({ token: url.pathname.split('/').pop(), title: aps.alert.title, at: minute() });
      return new Response(null, { status: 200 });
    },
  });
  const origin = String(await mf.ready).replace(/\/$/, '');
  const fetchFn = (url, init) => fetch(String(url).replace('https://housesitter-push.mendelow-studio.workers.dev', origin), init);
  const macs = cases();
  for (const m of macs) {
    const r = await fetch(`${origin}/phones`, { method: 'POST', body: JSON.stringify({ token: m.token }) });
    m.address = (await r.json()).address;
    const sealed = m.address.split('/').pop(), id = createHash('sha256').update(sealed).digest('hex'), copy = randomBytes(16).toString('hex');
    m.key = `${id}.${copy}.${createHmac('sha256', sealed).update(`agent:${copy}`).digest('hex')}`;
    m.sealed = sealed;
  }
  worlds.push({ notices, mf, origin, fetchFn, macs });
}

let broken = false, mended = false;
console.log(`${version}: ${knowsGone ? 'counts' : "doesn't count"} a missing ouro-v2 as "can't answer"`);
for (let turn = 0; minute() < END; turn++) {
  if (!broken && minute() >= BREAK) { broken = true; console.log(`${clock()} outage starts`); for (const w of worlds) for (const m of w.macs) { m.stop(); if (m.goesSilent) m.silent = true; } }
  if (!mended && minute() >= MEND) { mended = true; console.log(`${clock()} mended`); for (const w of worlds) for (const m of w.macs) { m.mend(); m.silent = false; } }
  for (const w of worlds) for (const m of w.macs) {
    const kvm = await fetch(`${w.origin}/here/${m.sealed}`, { method: 'POST' });
    if (kvm.status !== 200) throw new Error(`KVM check-in: ${kvm.status}`);
    if (m.silent) { if (m.last !== 'silent') m.log.push(`${clock()} says nothing`); m.last = 'silent'; continue; }
    const report = agentReport('Pip', { home: m.home, file: path.join(m.home, 'answered.json') });
    const { received, held } = await stillHere([m.key], { fetchFn: w.fetchFn, report });
    if (!received) throw new Error(`${m.name}: not received`);
    if (held) m.held = held;
    const says = report ? `ready=${report.ready}` : 'no report';
    if (m.last !== says) m.log.push(`${clock()} says ${says}`);
    m.last = says;
  }
  await new Promise((r) => setTimeout(r, Math.max(0, start + (turn + 1) * 60000 - Date.now())));
}

const TITLES = { "Your agent can't answer": 'unavailable', 'Your agent can answer again': 'available' };
let wrong = 0;
for (const w of worlds) for (const m of w.macs) {
  const sent = sendings.filter((s) => s.token === m.token).map((s) => ({ kind: TITLES[s.title] ?? s.title, at: s.at }));
  const held = (m.held ?? []).map((h) => ({ kind: h.kind, at: (h.at - start) / 60000 }));
  const [got, other] = w.notices === 'on' ? [sent, held] : [held, sent];
  const ok = JSON.stringify(got.map((g) => g.kind)) === JSON.stringify(m.want) && !other.length;
  if (!ok) wrong++;
  console.log(`\n${ok ? 'AS EXPECTED' : 'WRONG'} | notices ${w.notices} | ${m.name}`);
  for (const line of m.log) console.log(`   ${line}`);
  const show = (list) => list.map((g) => `${g.kind} at ${g.at.toFixed(1)}`).join(', ') || 'nothing';
  console.log(`   sent to the phone: ${show(sent)}; written down: ${show(held)}`);
}
for (const w of worlds) await w.mf.dispose();
console.log(`\n${version}: ${wrong ? `${wrong} not as expected` : 'all as expected'}`);
process.exit(wrong ? 1 : 0);
