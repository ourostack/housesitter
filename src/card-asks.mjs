// What people asked an agent for, as its desk keeps it: each thing is an entry under `## Asked for` on a card, with who asked and
// when, their words, and a box for each part. ouroboros writes them so (`heart/asks_to_cards.rs`) and its agents keep them.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const ENDED = ['done', 'cancelled'];
const foldersIn = (dir) => {
  try { return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && /^[A-Za-z0-9][\w.-]*$/.test(e.name)).map((e) => e.name); }
  catch (e) { if (e.code === 'ENOENT') return null; throw e; } // one it may not read is not an empty one
};

/** Every card of `desks` that hasn't ended, as `{ card: '<track>/<card>', text }`. The newest counts when more than one desk has it.
 *  Throws when none of the desks is here: no cards is not the same as nothing asked. */
export function liveCards(desks) {
  const newest = new Map();
  let here = false;
  for (const desk of new Set(desks)) {
    const tracks = foldersIn(desk);
    here ||= !!tracks;
    for (const track of tracks ?? []) {
      for (const slug of foldersIn(path.join(desk, track)) ?? []) {
        let text;
        try { text = fs.readFileSync(path.join(desk, track, slug, 'task.md'), 'utf8'); }
        catch (e) { if (e.code === 'ENOENT') continue; throw e; }
        const card = `${track}/${slug}`, { status, changed } = frontOf(text), before = newest.get(card);
        if (!before || (changed ?? 0) > (before.changed ?? 0)) newest.set(card, { card, text, status, changed });
      }
    }
  }
  if (!here) throw new Error("none of the agent's desks is on this Mac");
  return [...newest.values()].filter((c) => !ENDED.includes(c.status)).map(({ card, text }) => ({ card, text }));
}

function frontOf(text) {
  const front = /^---\r?\n([\s\S]*?)^---\s*$/m.exec(text)?.[1] ?? '';
  const said = (k) => new RegExp(`^${k}:\\s*['"]?([^'"\\r\\n]+)`, 'm').exec(front)?.[1].trim();
  return { status: said('status') ?? null, changed: Date.parse(said('updated')) || null };
}

// `27 December 2026, 10:40pm Seattle`. Agents write their own time, so that is how one without a zone is read.
function whenOf(said) {
  const [, day, hour = '12', minute = '00', half = 'am'] = /(\d{1,2} [A-Z][a-z]+ \d{4})(?:, (\d{1,2}):(\d\d) ?([ap]m))?/.exec(said) ?? [];
  return day ? Date.parse(`${day} ${hour}:${minute} ${half}`) || null : null;
}

// Behind a part come the step that does it and what was checked; behind the words, the message they came in. Those are for agents.
const partText = (said) => said.replace(/ \(`[^`]+`\).*$/, '').replace(/ \(checked \d{4}-.*$/, '').trim();
const wordsOf = (said) => {
  const quoted = /^"([\s\S]*)"(?: \([^"]*\))?$/.exec(said.trim());
  return (quoted ? quoted[1] : said).trim();
};

/** What a card says was asked: `{ status, changed, asks: [{ id, by, words, asked, parts: [{ text, done }] }] }`, `by` as the card names them.
 *  The id comes from the card and the entry's first line, so every Mac with the card gives it the same one. */
export function asksOn({ card, text }) {
  const section = /^## Asked for[ \t]*\r?\n([\s\S]*?)(?=^## |$(?![\s\S]))/m.exec(text)?.[1] ?? '';
  const asks = [];
  let ask = null;
  for (const line of section.split(/\r?\n/)) {
    const head = /^- \*\*([^*]+?):\*\*\s*(.*)$/.exec(line);
    if (head) {
      ask = { id: createHash('sha256').update(`${card}\n${line}`).digest('hex').slice(0, 24), by: head[1].split(',').at(-1).trim(), asked: whenOf(head[1]), said: head[2], parts: [] };
      asks.push(ask);
    } else if (/^\S/.test(line)) {
      ask = null; // other text, which is not part of the entry above it
    } else if (ask && line.trim()) {
      const [, mark, part] = /^\s+[-*+] (?:\[(.)\]|Done:)\s+(.*)$/.exec(line) ?? [];
      if (part) ask.parts.push({ text: partText(part), done: mark !== ' ' });
      else if (!ask.parts.length && !/^\s+[-*+] /.test(line)) ask.said += `\n${line.trim()}`;
    }
  }
  return { ...frontOf(text), asks: asks.map(({ said, ...a }) => ({ ...a, words: wordsOf(said) })) };
}
