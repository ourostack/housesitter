// Carries a KVM's "wake the phone" to Apple. The app trades its device token for an address here and gives that to its KVMs,
// which post to it as they do to a web page's push service (`push()` in device/page.py). The address is the device token,
// sealed with this Worker's key: nothing is stored, nobody can read it, and it wakes that one phone and no other.
// No words from a KVM pass through: only which of the notices below to show.
const NOTICES = {
  answer: ['Housesitter', 'Answered you.'],
  leave: ['Housesitter needs your OK', 'It has stopped to ask you something.'],
  mac: ['One of your Macs needs you', 'Open Housesitter to see which one.'],
};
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

export default {
  async fetch(request, env) {
    const { origin, pathname } = new URL(request.url);
    if (request.method !== 'POST') return say(404);
    if (pathname === '/phones') {
      const { token } = await request.json().catch(() => ({}));
      if (typeof token !== 'string' || !/^[0-9a-f]{64,200}$/.test(token)) return say(400, { error: 'token: the device token, in hex' });
      return say(200, { address: `${origin}/${await seal(env, token)}` });
    }
    let token;
    try { token = await unseal(env, pathname.slice(1)); } catch { return say(404); }
    const kind = request.headers.get('Topic');
    const [title, body] = NOTICES[kind] ?? NOTICES.answer;
    const turn = /^[0-9a-f-]{32,36}$/.exec(request.headers.get('X-Turn') ?? '')?.[0]; // which message it answers: a random number, so the phone can fetch the words
    const sent = await fetch(`https://api.push.apple.com/3/device/${token}`, {
      method: 'POST',
      headers: { authorization: `bearer ${await signature(env)}`, 'apns-topic': TOPIC, 'apns-push-type': 'alert', 'apns-priority': '10', 'apns-expiration': String(Math.floor(Date.now() / 1000) + 86400), 'apns-collapse-id': `housesitter-${turn && kind === 'answer' ? turn : kind}` },
      body: JSON.stringify({ aps: { alert: { title, body }, sound: 'default', 'thread-id': 'housesitter', 'mutable-content': 1 }, kind, turn }),
    });
    if (sent.ok) return say(201);
    const { reason } = await sent.json().catch(() => ({}));
    console.error(`apns: ${sent.status} ${reason}`);
    return say(sent.status === 410 || reason === 'BadDeviceToken' ? 410 : 502, { error: reason }); // 410: the KVM forgets this phone
  },
};
