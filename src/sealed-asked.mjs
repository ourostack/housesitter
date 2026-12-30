import { createCipheriv, randomBytes } from 'node:crypto';

const MOST = 1 << 20;
const fields = new Set(['asks', 'leave']);
const slot = /^[a-zA-Z0-9_-]{1,100}$/;

function permission(value) {
  if (value?.enabled !== true) return null;
  if (!Array.isArray(value.fields) || !value.fields.length || value.fields.some((f) => !fields.has(f)) ||
      !Array.isArray(value.askIds) || value.askIds.some((id) => typeof id !== 'string' || !id)) {
    throw new Error('Choose which asks and approval notices may leave before sending a report.');
  }
  return { fields: [...new Set(value.fields)].sort(), askIds: [...new Set(value.askIds)].sort() };
}

/** An opaque machine slot and ciphertext are all an intermediary receives. The supplied key belongs only to that machine
 * and its owner's phone; establishing that authorization is deliberately not part of sending a report. */
export function sealAsked({ machine, sequence, at, report }, key) {
  if (!slot.test(machine) || !Number.isSafeInteger(sequence) || sequence < 1 || !Number.isSafeInteger(at) || at < 0 ||
      !Buffer.isBuffer(key) || key.length !== 32 || report?.id !== machine) {
    throw new Error('A sealed report needs a machine slot, increasing sequence, UTC time and its authorized 32-byte key.');
  }
  const plain = Buffer.from(JSON.stringify({ sequence, at, report }));
  if (plain.length > MOST) throw new Error('The approved report exceeds 1 MiB.');
  const nonce = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(`housesitter/asked/1/${machine}`));
  const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
  return { version: 1, machine, sealed: Buffer.concat([nonce, encrypted, cipher.getAuthTag()]).toString('base64') };
}

/** No permission means no record read and no send. The operator approves whole named asks and, separately, approval notices.
 * Permission is checked again after reading, so a revocation or narrower choice cannot let a queued report leave. */
export async function publishAsked({ policy, read, send, key, machine, sequence, now = Date.now }) {
  const allowed = permission(await policy());
  if (!allowed) return { sent: false, why: 'Nothing is approved to leave this machine.' };
  const record = await read();
  const report = {
    id: machine, agent: record.agent, mac: record.mac, quiet: false,
    asks: allowed.fields.includes('asks') ? record.asks.filter((ask) => allowed.askIds.includes(ask.id)) : [],
    leave: allowed.fields.includes('leave') ? record.leave : [],
  };
  const envelope = sealAsked({ machine, sequence, at: now(), report }, key);
  if (JSON.stringify(permission(await policy())) !== JSON.stringify(allowed)) {
    return { sent: false, why: 'Permission changed before the report could leave.' };
  }
  await send(envelope);
  return { sent: true };
}
