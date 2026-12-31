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
  unavailable: ["Your agent can't answer", 'The house is online, but none of its Macs has reported your agent ready for 15 minutes.'],
  available: ['Your agent can answer again', 'One of its Macs reports it ready.'],
};
const QUIET_MS = 15 * 60000;
const AGENT_MS = 15 * 60000; // an update or a busy spell puts itself right well within it
const FRESH_MS = 2.5 * 60000; // Macs and KVMs check in every minute, so one lost check-in leaves two and is no outage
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

async function wake(env, address, kind, turn, agent) {
  const [title, body] = NOTICES[kind] ?? NOTICES.answer;
  const house = agent || kind === 'quiet' || kind === 'back'; // shown as it is; a tap opens the list of Macs
  const collapse = agent ? `${kind}-${agent}` : turn && kind === 'answer' ? turn : kind;
  let token;
  try { token = await unseal(env, address); } catch { return say(410); } // sealed with a SEAL since replaced
  const sent = await fetch(`https://api.push.apple.com/3/device/${token}`, {
    method: 'POST',
    headers: { authorization: `bearer ${await signature(env)}`, 'apns-topic': TOPIC, 'apns-push-type': 'alert', 'apns-priority': '10', 'apns-expiration': String(Math.floor(Date.now() / 1000) + 86400), 'apns-collapse-id': `housesitter-${collapse}` },
    body: JSON.stringify({ aps: { alert: { title, body }, sound: 'default', 'thread-id': 'housesitter', 'mutable-content': house ? undefined : 1 }, kind: house ? 'mac' : kind, turn }),
  });
  if (sent.ok) return say(201);
  const { reason } = await sent.json().catch(() => ({}));
  console.error(`apns: ${sent.status} ${reason}`);
  return say(sent.status === 410 || reason === 'BadDeviceToken' ? 410 : 502, { error: reason }); // 410: the phone is forgotten
}

// A plain check-in hash is available to the tailnet. Only a KVM with the sealed
// address can grant an owner's Mac permission to report a copy (device/page.py).
async function permitted(address, { copy, proof }) {
  const key = await crypto.subtle.importKey('raw', text.encode(address), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  const signature = Uint8Array.from(proof.match(/../g), (pair) => parseInt(pair, 16));
  return crypto.subtle.verify('HMAC', key, signature, text.encode(`agent:${copy}`));
}

// A Mac that couldn't find out (`unknown`, when it last said so) hasn't said its agent is down. While it keeps saying so,
// no notice about the agent is due. Nor does a Mac that says nothing: a swamped one's check-ins can fail for a quarter of
// an hour while its agent answers people, and its own KVM watches for a dead one. `no` is when a copy last said it can't, and
// `at` when that began.
const saysNo = ({ no, unknown }, now) => !unknown && now - no < FRESH_MS;
const lastWord = ({ at, unknown = 0 }) => Math.max(at, unknown);

// The one alarm belongs to the earliest change. If the whole house stopped checking in,
// wait for the house alarm, not a cascade of notices about agents that lost power with it.
function nextNotice({ seen, told, resumed = 0, agents = {} }, now) {
  if (told === 'quiet') return now - seen < QUIET_MS ? { kind: 'back', at: now } : null;
  let next = { kind: 'quiet', at: seen + QUIET_MS };
  for (const [agent, { copies, alerted, unsure, retry = 0, retired = 0 }] of Object.entries(agents)) {
    const reports = Object.values(copies);
    const down = reports.filter((r) => saysNo(r, now)).map((r) => r.at);
    const deadline = Math.max(resumed, retired, Math.min(...down), ...reports.map((r) => r.unknown ?? 0)) + AGENT_MS;
    const back = alerted && reports.some((r) => r.ready && !r.unknown && now - r.at < FRESH_MS);
    if (!back && ((alerted && !unsure) || !down.length)) continue;
    const at = Math.max(retry, back ? now : deadline);
    if (at < next.at) next = { kind: back ? 'available' : 'unavailable', agent, at };
  }
  return next;
}

/** One for each phone. Only the alarm sends, never the Macs or KVMs checking in. */
export class House {
  constructor(ctx, env) { Object.assign(this, { ctx, storage: ctx.storage, env }); }

  async read() {
    const state = Object.fromEntries(await this.storage.get(['address', 'seen', 'heard', 'resumed', 'due', 'told', 'agents', 'held']));
    // Once notices are on, the phone still has to hear of an outage that was only written down.
    if (this.env.AGENT_NOTICES === 'on') for (const a of Object.values(state.agents ?? {})) if (a.held) Object.assign(a, { alerted: false, held: false });
    return state;
  }

  // Until AGENT_NOTICES is on (wrangler.jsonc), a notice about an agent is written down in place of being sent.
  trial({ held = [] }) { return this.env.AGENT_NOTICES === 'on' ? {} : { held }; }

  async schedule(next) {
    if (!next) return;
    await this.storage.put('due', next.at);
    await this.storage.setAlarm(next.at);
  }

  async fetch(request) {
    if (request.method === 'DELETE') { await this.storage.deleteAll(); return say(200); }
    const { address, report } = await request.json();
    if (report) {
      const phone = await this.storage.get('address');
      if (!phone) return say(404);
      if (!await permitted(phone, report)) return say(403);
    }
    return this.ctx.blockConcurrencyWhile(() => this.record(address, report));
  }

  async record(address, report) {
    const state = await this.read(), now = Date.now();
    if (address) await this.storage.put('address', address);
    else if (!state.address) return say(404); // a Mac's check-in, for a phone no KVM has named
    const agents = state.agents ??= {};
    if (report?.gone) {
      const a = agents[report.agent];
      const last = a?.copies[report.copy];
      if (last) {
        // Retiring today's only answering copy doesn't mean nobody answered yesterday.
        a.retired = Math.max(a.retired ?? 0, last.ready && now - last.at < FRESH_MS ? now : lastWord(last));
        delete a.copies[report.copy];
        if (!Object.keys(a.copies).length) delete agents[report.agent];
        await this.storage.put('agents', agents);
        await this.schedule(nextNotice(state, now));
      }
      return say(200);
    }
    // The KVM may come back before the Macs after a power or network outage.
    // `heard` is this check's own: a Worker from before it keeps `seen` but hears no agent, so a rollback is a gap too.
    if (now - state.heard >= FRESH_MS) {
      state.resumed = now;
      await this.storage.put('resumed', now);
    }
    state.seen = now;
    await this.storage.put({ seen: now, heard: now });
    if (report) {
      const { agent, copy, ready } = report;
      if (ready === null && !agents[agent]) { // not knowing enrolls no agent
        await this.schedule(nextNotice(state, now));
        return say(200, { watched: false, ...this.trial(state) });
      }
      if ((!agents[agent] && Object.keys(agents).length >= 16) ||
          (agents[agent] && !agents[agent].copies[copy] && Object.keys(agents[agent].copies).length >= 16)) {
        await this.schedule(nextNotice(state, now));
        return say(429);
      }
      const a = agents[agent] ??= { copies: {} };
      const last = a.copies[copy];
      // The first failure starts the full wait; repeating it must not restart that clock, and any copy that can answer does.
      // Time it couldn't tell, or said nothing, isn't counted as failing, so it moves the clock on.
      const untold = last?.unknown ? now - last.unknown : last?.no && !saysNo(last, now) ? now - last.no : 0;
      const at = ready || !last?.no ? now : Math.min(now, last.at + untold);
      a.copies[copy] = ready === null ? { at, ready: last?.ready ?? false, unknown: now, no: last?.no } : { at, ready, ...(ready ? {} : { no: now }) };
      if (ready) for (const c of Object.values(a.copies)) if (!c.ready) c.at = now;
      await this.storage.put('agents', agents);
      if ((last?.unknown ? null : last?.ready) !== ready || (ready && now - last.at >= FRESH_MS)) console.log(`agent ${agent.slice(0, 8)} copy ${copy.slice(0, 8)} ready=${ready}`);
    }
    await this.schedule(nextNotice(state, now));
    return say(200, report ? { watched: true, ...this.trial(state) } : {});
  }

  async alarm() {
    const state = await this.read(), now = Date.now();
    if (!state.address) return;
    const next = nextNotice(state, now);
    if (!next || next.at > now) return this.schedule(next);
    // Only a late *house* deadline is evidence of a Worker outage, not an earlier agent alarm.
    if (next.kind === 'quiet' && now - Math.max(state.due, next.at) > 5 * 60000) return this.schedule({ at: now + QUIET_MS });
    // A recovery goes the same way as the notice it follows.
    const a = state.agents?.[next.agent];
    if (next.agent && (next.kind === 'available' ? a.held : this.env.AGENT_NOTICES !== 'on')) {
      console.log(`agent ${next.agent.slice(0, 8)} not sent: ${next.kind}`);
      await this.storage.put('held', [...(state.held ?? []), { at: now, agent: next.agent, kind: next.kind }].slice(-50));
      return this.ctx.blockConcurrencyWhile(() => this.afterSend(next, say(200), false, true));
    }
    let lost = false; // Apple may have delivered it, though its answer never came
    const sent = await wake(this.env, state.address, next.kind, undefined, next.agent).catch((e) => { console.error(`house: ${e.message}`); lost = true; return say(502); });
    if (sent.status === 410) return this.storage.deleteAll();
    return this.ctx.blockConcurrencyWhile(() => this.afterSend(next, sent, lost));
  }

  async afterSend(next, sent, lost, held = false) {
    const latest = await this.read(); // a Mac may have checked in while Apple answered
    if (!latest.address) return;
    if (next.agent) {
      const a = latest.agents?.[next.agent];
      if (!a) return; // deliberately retired during the send
      // Unsure what the phone last showed, it is told whichever is true by then.
      if (sent.ok || lost) Object.assign(a, { alerted: lost || next.kind === 'unavailable', unsure: lost, held });
      a.retry = sent.ok ? 0 : Date.now() + 60000;
      await this.storage.put('agents', latest.agents);
    } else {
      if (!sent.ok) return this.schedule({ at: Date.now() + 60000 });
      latest.told = next.kind;
      await this.storage.put('told', latest.told);
    }
    await this.schedule(nextNotice(latest, Date.now()));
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
    if (here) {
      const body = mac ? {} : { address: to };
      if (mac && request.headers.get('content-type') === 'application/json') {
        const { agent, copy, proof, ready, gone } = await request.json().catch(() => null) ?? {};
        const tag = (s) => typeof s === 'string' && /^[0-9a-f]{32}$/.test(s);
        if (!tag(agent) || !tag(copy) || typeof proof !== 'string' || !/^[0-9a-f]{64}$/.test(proof) ||
            !(gone === true ? ready === undefined : gone === undefined && (ready === null || typeof ready === 'boolean'))) return say(400);
        body.report = { agent, copy, proof, ready, gone };
      }
      return house.fetch('https://house/', { method: 'POST', body: JSON.stringify(body) });
    }
    const turn = /^[0-9a-f-]{32,36}$/.exec(request.headers.get('X-Turn') ?? '')?.[0]; // which message it answers: a random number, so the phone can fetch the words
    const topic = request.headers.get('Topic');
    const sent = await wake(env, to, ['answer', 'leave', 'mac'].includes(topic) ? topic : 'answer', turn);
    if (sent.status === 410) await house.fetch('https://house/', { method: 'DELETE' });
    return sent;
  },
};
