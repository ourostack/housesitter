// No OS inspection: both the model lookup and the observed windows are fixture inputs.
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
const load = (name) => import(pathToFileURL(resolve(`mac/src/${name}.mjs`)));
const mac = await load('check-in');
const detector = await load('prompts');
const machines = [
  { agent: 'Pine', host: 'pine-mini', computer: "Pine's Mac mini" },
  { agent: 'Birch', host: 'birch-mini', computer: 'birch-mini' },
  { agent: 'Birchwood', host: 'birchwood-mini', computer: 'Birchwood Workshop Mac mini' },
];
const before = [[], [], []];
const result = {};
for (const [phase, active] of [
  ['healthy', -1], ['one', 1], ['alternate', 0], ['reset', -1],
  ['first', 1], ['second', 1], ['clear', -1], ['existing', -1], ['named', -1],
]) {
  result[phase] = [];
  for (const [i, m] of machines.entries()) {
    const windows = active === i ? [{ owner: 'SecurityAgent', width: 460, id: 65 }] : [];
    const run = (bin) => {
      if (bin === '/usr/sbin/scutil') return { stdout: m.computer };
      assert.equal(bin, '/usr/sbin/system_profiler');
      return { stdout: 'Model Name: Mac mini\n' };
    };
    const fleet = { agent: m.agent, kind: 'personal' };
    if (phase === 'named') fleet.name = ["Pine's Mac mini", "Birch's Mac mini", 'Birchwood Workshop Mac mini'][i];
    else if (phase !== 'existing' && mac.goodName) fleet.name = mac.goodName(m.agent, run);
    const input = { fleet, hostname: m.host + '.local', freeGb: 300 };
    if (detector.openPrompts) {
      const found = await detector.openPrompts(before[i], async () => windows);
      before[i] = found.up;
      input.prompts = found.say;
    }
    let posted;
    const checked = await mac.checkIn(mac.record(input), [{ kvm: 'sample.invalid', online: true }], {
      fetchFn: async (url, init) => {
        assert.equal(url, 'https://sample.invalid:8443/api/check-in');
        posted = JSON.parse(init.body);
        return { ok: true };
      },
    });
    assert.equal(checked[0].ok, true);
    result[phase].push({ windows, posted });
  }
}
console.log(JSON.stringify({ detector: !!detector.openPrompts, naming: !!mac.goodName, result }, null, 2));
