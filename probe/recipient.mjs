// A made-up recipient for housesitter-prompt/1. It admits each key once and writes down every request it gets.
import fs from 'node:fs';
const [log, modeFile] = process.argv.slice(2);
let text = ''; for await (const c of process.stdin) text += c;
const r = JSON.parse(text), mode = fs.existsSync(modeFile) ? fs.readFileSync(modeFile, 'utf8').trim() : 'ok';
const before = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
const fresh = r.kind === 'deliver' && !before.some((b) => b.kind === 'deliver' && b.inbound_key === r.inbound_key && b.admitted);
fs.appendFileSync(log, JSON.stringify({ ...r, mode, admitted: r.kind === 'deliver' && mode !== 'refuse', fresh: fresh && mode !== 'refuse' }) + '\n');
if (r.kind === 'capabilities') console.log(JSON.stringify({ protocol: r.protocol, authorized: mode !== 'cannot', can_act: true, idempotent: true }));
else if (mode === 'lost') process.exit(1); // admitted, but its answer never arrives
else console.log(JSON.stringify({ protocol: r.protocol, inbound_key: r.inbound_key, accepted: mode !== 'refuse' }));
