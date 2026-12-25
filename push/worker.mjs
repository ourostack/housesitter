// Carries a KVM's "wake the phone" to Apple. The app trades its device token for an address here and gives that to its KVMs,
// which post to it as they do to a web page's push service (`push()` in device/page.py). The address is the device token,
// sealed with this Worker's key: nobody can read it, and it wakes that one phone and no other.
// No words from a KVM pass through: only which of the notices below to show.
// It is also the one part that is outside the house, so it notices when the whole house goes quiet (`House`, below).
const NOTICES = {
  answer: ['Housesitter', 'Answered you.'],
  leave: ['Housesitter needs your OK', 'It has stopped to ask you something.'],
  mac: ['One of your Macs needs you', 'Open Housesitter to see which one.'],
  quiet: ['Your house has gone quiet', 'Nothing in it has checked in for 15 minutes. Its power or internet is probably out.'],
  back: ['Your house is back', 'Housesitter hears from it again.'],
};
const QUIET_MS = 15 * 60000;
const TOPIC = 'bot.ouro.housesitter';
const text = new TextEncoder();
const b64 = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const bytes = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const sealer = async (env) => crypto.subtle.importKey('raw', await crypto.subtle.digest('SHA-256', text.encode(env.SEAL)), 'AES-GCM', false, ['encrypt', 'decrypt']);

async function seal(env, words) {
  // From the token itself, so a phone that asks again gets the address its KVMs already have, and is told once.
  const iv = new Uint8Array(await crypto.subtle.digest('SHA-256', text.encode(`${env.SEAL} ${words}`))).slice(0, 12);
  const shut = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await sealer(env), text.encode(words));
  return b64(new Uint8Array([...iv, ...new Uint8Array(shut)]));
}

async function unseal(env, address) {
  const all = bytes(address);
  return new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: all.slice(0, 12) }, await sealer(env), all.slice(12)));
}

let signed; // Apple wants one signature kept for 20 to 60 minutes, not a new one a message
async function signature(env) {
  const now = Math.floor(Date.now() / 1000);
  if (signed?.key === env.APNS_KEY_ID && now - signed.at < 2400) return signed.jwt;
  const key = await crypto.subtle.importKey('pkcs8', bytes(env.APNS_KEY_P8.replace(/-----[^-]+-----|\s/g, '')), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const words = [{ alg: 'ES256', kid: env.APNS_KEY_ID }, { iss: env.APNS_TEAM_ID, iat: now }].map((part) => b64(text.encode(JSON.stringify(part)))).join('.');
  signed = { key: env.APNS_KEY_ID, at: now, jwt: `${words}.${b64(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, text.encode(words)))}` };
  return signed.jwt;
}

const say = (status, body = {}) => Response.json(body, { status });

async function wake(env, address, kind, turn) {
  const [title, body] = NOTICES[kind] ?? NOTICES.answer;
  const house = kind === 'quiet' || kind === 'back'; // shown as it is, since no KVM may be there to ask for words; a tap opens the list of Macs
  let token;
  try { token = await unseal(env, address); } catch { return say(410); } // sealed with a SEAL since replaced
  const sent = await fetch(`https://api.push.apple.com/3/device/${token}`, {
    method: 'POST',
    headers: { authorization: `bearer ${await signature(env)}`, 'apns-topic': TOPIC, 'apns-push-type': 'alert', 'apns-priority': '10', 'apns-expiration': String(Math.floor(Date.now() / 1000) + 86400), 'apns-collapse-id': `housesitter-${turn && kind === 'answer' ? turn : kind}` },
    body: JSON.stringify({ aps: { alert: { title, body }, sound: 'default', 'thread-id': 'housesitter', 'mutable-content': house ? undefined : 1 }, kind: house ? 'mac' : kind, turn }),
  });
  if (sent.ok) return say(201);
  const { reason } = await sent.json().catch(() => ({}));
  console.error(`apns: ${sent.status} ${reason}`);
  return say(sent.status === 410 || reason === 'BadDeviceToken' ? 410 : 502, { error: reason }); // 410: the phone is forgotten
}

/** One for each phone address: when anything in its house last checked in, and what the phone was last told. Check-ins only
 *  note the time and set the alarm. The alarm alone sends, by comparing the two, so repeats and any order come out the same. */
export class House {
  constructor({ storage }, env) { Object.assign(this, { storage, env }); }

  async wakeIn(ms) {
    await this.storage.put('due', Date.now() + ms);
    await this.storage.setAlarm(Date.now() + ms);
  }

  async fetch(request) {
    if (request.method === 'DELETE') { await this.storage.deleteAll(); return say(200); }
    const { address } = await request.json();
    if (address) await this.storage.put('address', address);
    else if (!await this.storage.get('address')) return say(404); // a Mac's check-in, for a phone no KVM has named
    await this.storage.put('seen', Date.now());
    await this.wakeIn(await this.storage.get('told') === 'quiet' ? 0 : QUIET_MS);
    return say(200);
  }

  async alarm() {
    const { address, seen, due, told = 'back' } = Object.fromEntries(await this.storage.get(['address', 'seen', 'due', 'told']));
    if (!address) return;
    const now = Date.now(), news = now - seen >= QUIET_MS ? 'quiet' : 'back';
    if (news !== told) {
      // An alarm this late means Cloudflare was down, and check-ins couldn't arrive either: give the house its 15 minutes again.
      if (news === 'quiet' && now - due > 5 * 60000) return this.wakeIn(QUIET_MS);
      const sent = await wake(this.env, address, news).catch((e) => { console.error(`house: ${e.message}`); return say(502); });
      if (sent.status === 410) return this.storage.deleteAll();
      if (!sent.ok) return this.wakeIn(60000);
      await this.storage.put('told', news);
    }
    const last = await this.storage.get('seen'); // it may have checked in while Apple answered
    if (news === 'back') await this.wakeIn(Math.max(0, last + QUIET_MS - Date.now()));
    else if (last !== seen) await this.wakeIn(0);
  }
}

export default {
  async fetch(request, env) {
    const { origin, pathname } = new URL(request.url);
    if (request.method !== 'POST') return say(404);
    if (pathname === '/phones') {
      const { token } = await request.json().catch(() => ({}));
      if (typeof token !== 'string' || !/^[0-9a-f]{64,200}$/.test(token)) return say(400, { error: 'token: the device token, in hex' });
      return say(200, { address: `${origin}/${await seal(env, token)}` });
    }
    // /here/<address> from a KVM, or /here/<its SHA-256> from a Mac, which can say it's there but can't wake the phone.
    const here = pathname.startsWith('/here/'), to = pathname.slice(here ? 6 : 1);
    const mac = here && /^[0-9a-f]{64}$/.test(to);
    if (!mac) try { await unseal(env, to); } catch { return say(404); }
    const id = mac ? to : [...new Uint8Array(await crypto.subtle.digest('SHA-256', text.encode(to)))].map((b) => b.toString(16).padStart(2, '0')).join('');
    const house = env.HOUSES.get(env.HOUSES.idFromName(id));
    if (here) return house.fetch('https://house/', { method: 'POST', body: JSON.stringify(mac ? {} : { address: to }) });
    const turn = /^[0-9a-f-]{32,36}$/.exec(request.headers.get('X-Turn') ?? '')?.[0]; // which message it answers: a random number, so the phone can fetch the words
    const sent = await wake(env, to, request.headers.get('Topic'), turn);
    if (sent.status === 410) await house.fetch('https://house/', { method: 'DELETE' });
    return sent;
  },
};
