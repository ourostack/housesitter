// A stand-in for ouro-v2's `status`. As the real one does, it answers only to the exact spelling of the agent's folder.
const fs = require('fs'), os = require('os'), path = require('path');
const args = process.argv.slice(2), name = args[args.indexOf('--agent') + 1];
fs.appendFileSync('/tmp/try/asked.log', `${JSON.stringify(args)}\n`);
const names = fs.readdirSync(path.join(os.homedir(), 'AgentBundles')).filter((f) => f.endsWith('.ouro')).map((f) => f.slice(0, -5));
if (args[0] !== 'status' || !names.includes(name)) {
  console.log(JSON.stringify({ ok: false, error: { code: 'arc_store_error', exit: 1, message: 'status: control API error: invalid daemon status reply.' } }));
  process.exit(1);
}
const state = JSON.parse(fs.readFileSync('/tmp/try/agent.json', 'utf8'));
console.log(JSON.stringify({ ok: true, data: { agent: name, ...state } }));
