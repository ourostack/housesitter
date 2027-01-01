// Synthetic producer-contract input through the real feed. This does not stand in for producer delivery.
import { asked } from '../src/asked.mjs';

const now = Date.now(), hour = 3600000;
const steps = [
  { step: 'Approve the invitation', wait: { state: 'waiting', reason: 'a review of the invitation wording', since: now - 2 * hour } },
  { step: 'Confirm the date', wait: { state: 'waiting', reason: 'a person to confirm the date', since: null } },
  { step: 'Print the invitations', wait: { state: 'ready', reason: 'the print layout review finished', since: now - hour } },
  { step: 'Choose the flowers' },
  { step: 'Find a venue', done: true, wait: { state: 'waiting', reason: 'an obsolete wait', since: now - 3 * hour } },
];
const { report } = asked({
  asks: [{ id: 'garden-day', origin: { friendId: 'sample-owner' }, words: 'Prepare a garden open day', createdAt: new Date(now - 3 * hour).toISOString(), updatedAt: new Date(now - hour).toISOString(), steps }],
  tasks: [{ id: 'sample-job', enabled: true, status: 'active', trust: 'family', next_run_ms: now + hour, prompt: 'Promise-Step: garden-day#3' }],
  leave: [], machine: 'sample', friends: [{ id: 'sample-owner', kind: 'human', trustLevel: 'family', externalIds: [{ provider: 'local' }] }],
}, { now });
console.log(JSON.stringify(report));
