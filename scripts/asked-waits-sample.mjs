// Synthetic waits in the shape the KVM takes, for the real feed and the app. Cards record none yet, so nothing here stands in for a sender.
const now = Date.now(), hour = 3600000;
const parts = [
  { text: 'Approve the invitation', done: false, wait: { state: 'waiting', reason: 'a review of the invitation', since: now - 2 * hour } },
  { text: 'Confirm the date', done: false, wait: { state: 'waiting', reason: 'a person to confirm the date', since: null } },
  { text: 'Print the invitations', done: false, who: { now: false, next: now + hour }, wait: { state: 'ready', reason: 'the sample review finished', since: now - hour } },
  { text: 'Choose the flowers', done: false, wait: null },
  { text: 'Find a venue', done: true, by: now - hour },
];
console.log(JSON.stringify({ asks: [{ id: 'garden-day', words: 'Prepare a garden open day', asked: now - 3 * hour, changed: now - hour, waits: false, parts }] }));
