// A Mac's screen as it is now, and a mouse and keyboard on it, through the two WebSockets page.py passes on: kvmd-media's
// H.264, which the phone decodes itself (WebCodecs), and kvmd's own input events.
const SOON = 1500;
const PING = new Uint8Array([0]);

/** A WebSocket that comes back until it is closed, and says something every few seconds so the KVM knows we're here. */
function line(url, { opened, heard, lost }) {
  let ws;
  let over = false;
  let again;
  const dial = () => {
    ws = new WebSocket(url);
    ws.binaryType = 'arraybuffer';
    ws.onopen = () => opened?.();
    ws.onmessage = (e) => heard?.(e.data);
    ws.onclose = () => { if (!over) { lost?.(); again = setTimeout(dial, SOON); } };
  };
  dial();
  const beat = setInterval(() => { if (ws.readyState === 1) ws.send(PING); }, 4000);
  return {
    send: (type, event) => { if (ws.readyState !== 1) return false; ws.send(JSON.stringify({ event_type: type, event })); return true; },
    close: () => { over = true; clearInterval(beat); clearTimeout(again); ws.close(); },
  };
}

/** The H.264 profile and level a key frame declares, as WebCodecs names it, or null when it has none. */
export function codecOf(frame) {
  for (let i = 0; i + 6 < Math.min(frame.length, 200); i++) {
    if (!frame[i] && !frame[i + 1] && frame[i + 2] === 1 && (frame[i + 3] & 31) === 7) {
      return `avc1.${[...frame.subarray(i + 4, i + 7)].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
    }
  }
  return null;
}

/** Draws the screen on a canvas. `state` hears 'waiting', 'live', 'dark' (connected, no picture), 'lost' or 'unable'. */
export function watch(url, canvas, state = () => {}) {
  if (!('VideoDecoder' in window)) { state('unable'); return { close() {} }; }
  const pen = canvas.getContext('2d');
  let now = '';
  const say = (s) => { if (s !== now) { now = s; state(s); } };
  let decoder = null;
  let dark;
  const reset = () => { if (decoder && decoder.state !== 'closed') decoder.close(); decoder = null; };
  const expect = () => { clearTimeout(dark); dark = setTimeout(() => say('dark'), 6000); };
  const start = (codec) => {
    decoder = new VideoDecoder({
      output(frame) {
        if (canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight) Object.assign(canvas, { width: frame.displayWidth, height: frame.displayHeight });
        pen.drawImage(frame, 0, 0);
        frame.close();
        expect();
        say('live');
      },
      error: reset, // the next key frame starts a new one
    });
    decoder.configure({ codec, optimizeForLatency: true });
  };
  const wire = line(`${url}/api/screen`, {
    opened: expect,
    lost() { clearTimeout(dark); reset(); say('lost'); },
    heard(data) {
      if (typeof data === 'string') {
        if (JSON.parse(data).event_type === 'media') wire.send('start', { type: 'video', format: 'h264' });
        return;
      }
      const bytes = new Uint8Array(data);
      if (bytes[0] !== 1) return;
      const key = bytes[1] === 1;
      const frame = bytes.subarray(2);
      if (decoder?.decodeQueueSize > 10) reset(); // the phone fell behind: from the next key frame on, it's now again
      if (!decoder) {
        const codec = key && codecOf(frame);
        if (!codec) return;
        start(codec);
      }
      decoder.decode(new EncodedVideoChunk({ type: key ? 'key' : 'delta', timestamp: performance.now() * 1000, data: frame }));
    },
  });
  say('waiting');
  return { close() { clearTimeout(dark); wire.close(); reset(); } };
}

const SHIFTED = { '!': 'Digit1', '@': 'Digit2', '#': 'Digit3', $: 'Digit4', '%': 'Digit5', '^': 'Digit6', '&': 'Digit7', '*': 'Digit8', '(': 'Digit9', ')': 'Digit0', _: 'Minus', '+': 'Equal', '{': 'BracketLeft', '}': 'BracketRight', '|': 'Backslash', ':': 'Semicolon', '"': 'Quote', '<': 'Comma', '>': 'Period', '?': 'Slash', '~': 'Backquote' };
const PLAIN = { ' ': 'Space', '\n': 'Enter', '\t': 'Tab', '-': 'Minus', '=': 'Equal', '[': 'BracketLeft', ']': 'BracketRight', '\\': 'Backslash', ';': 'Semicolon', "'": 'Quote', ',': 'Comma', '.': 'Period', '/': 'Slash', '`': 'Backquote' };
// What a phone's keyboard puts in place of the plain character.
const SMART = { '‘': "'", '’': "'", '“': '"', '”': '"', '–': '-', '—': '--', '…': '...', '\u00a0': ' ' };

/** The key on a US keyboard for one character, as [code, with Shift], or null when it has none. */
export function keyFor(c) {
  if (/[a-z]/.test(c)) return [`Key${c.toUpperCase()}`, false];
  if (/[A-Z]/.test(c)) return [`Key${c}`, true];
  if (/[0-9]/.test(c)) return [`Digit${c}`, false];
  return PLAIN[c] ? [PLAIN[c], false] : SHIFTED[c] ? [SHIFTED[c], true] : null;
}

/** The Mac's mouse and keyboard. The pointer is a point on the screen, each way from 0 to 1. */
export function hands(url, lost) {
  const wire = line(`${url}/api/hands`, { lost });
  const at = { x: 0.5, y: 0.5 };
  let turn = Promise.resolve();
  const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });
  const key = (code, state, finish) => wire.send('key', { key: code, state, finish });
  const press = (code, held = []) => {
    turn = turn.then(async () => {
      for (const h of held) key(h, true);
      key(code, true, true);
      for (const h of [...held].reverse()) key(h, false);
      await wait(15); // pasted text comes in no faster than a Mac takes it
    });
  };
  const place = (v) => Math.round(Math.min(1, Math.max(0, v)) * 65534 - 32767);
  return {
    at,
    move(x, y) {
      Object.assign(at, { x: Math.min(1, Math.max(0, x)), y: Math.min(1, Math.max(0, y)) });
      wire.send('mouse_move', { to: { x: place(at.x), y: place(at.y) } });
    },
    button: (button, state) => wire.send('mouse_button', { button, state }),
    click(button = 'left', held = []) {
      const click = () => { this.button(button, true); this.button(button, false); };
      if (!held.length) click();
      // The KVM sends keys and the mouse apart, so a held key gets a moment to arrive first and to outlast the click.
      else turn = turn.then(async () => { for (const h of held) key(h, true); await wait(50); click(); await wait(50); for (const h of held) key(h, false); });
    },
    scroll: (x, y) => wire.send('mouse_wheel', { delta: { x, y } }),
    press,
    /** Types it, and returns the characters a US keyboard hasn't got. */
    type(text, held = []) {
      const missing = [];
      for (const c of [...text].flatMap((ch) => [...(SMART[ch] ?? ch)])) {
        const k = keyFor(c);
        if (k) press(k[0], k[1] ? [...held, 'ShiftLeft'] : held);
        else missing.push(c);
      }
      return missing.join('');
    },
    close: wire.close,
  };
}
