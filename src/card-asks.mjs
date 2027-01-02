// What people asked an agent for, as its desk keeps it: each thing is an entry under `## Asked for` on a card, with who asked and
// when, their words, and a box for each part. What ouroboros moved from its own older records (`heart/asks_to_cards.rs`) has a
// section of its own instead, with its parts in the card's Steps table.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const ENDED = ['done', 'cancelled'];
const OVER = ['delivered', 'merged', 'dropped', 'done']; // a step that nothing is left of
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

// `27 December 2026, 10:40pm Seattle, Ada, iMessage`: who asked comes after the time, and agents may say behind it where they did.
const askerOf = (head) => {
  const said = head.split(',').map((s) => s.trim());
  const time = said.findLastIndex((s) => /\b\d{1,2}(?::\d\d| ?[ap]m\b)|^\d{1,2} [A-Z][a-z]+ \d{4}$|\b(?:morning|noon|afternoon|evening|night|midnight)\b/.test(s));
  return (time < 0 ? said.at(-1) : said[time + 1]) ?? '';
};

// Behind a part come the step that does it and what was checked; behind the words, the message they came in. Those are for agents.
const partText = (said) => said.replace(/ \(`[^`]+`\).*$/, '').replace(/ \(checked \d{4}-.*$/, '').trim();
const wordsOf = (said) => {
  const quoted = /^"([\s\S]*)"(?: \([^"]*\))?$/.exec(said.trim());
  return (quoted ? quoted[1] : said).trim();
};

/** The issues and pull requests that do a step, as `<owner>/<repository>#<number>`: the one in review, and those it waits for to merge or
 *  close. Any other it mentions may be history, and a wait for a release is over only after its work is. */
function issuesOf({ state, evidence = '' } = {}) {
  const issue = String.raw`([\w-]+\/[\w.-]+)(?:#|\/(?:pull|issues)\/)(\d+)`, name = ([, repo, n]) => `${repo}#${n}`;
  const review = state === 'in review' ? new RegExp(issue).exec(evidence) : null;
  const waits = [...evidence.matchAll(/Waits for .*?(?=\. |$)/g)].flatMap(([said]) => [...said.matchAll(new RegExp(`${issue} to (?:merge|close)\\b`, 'g'))]);
  return [...new Set([...review ? [review] : [], ...waits].map(name))];
}
const withIssues = (part, step) => {
  const on = part.done ? [] : issuesOf(step);
  return on.length ? { ...part, on } : part;
};

const idOf = (...of) => createHash('sha256').update(of.join('\n')).digest('hex').slice(0, 24);

/** The state and evidence of each row of the card's Steps table. */
function stepsOf(text) {
  const table = /^## Steps[ \t]*\r?\n([\s\S]*?)(?=^## |$(?![\s\S]))/m.exec(text)?.[1] ?? '';
  return new Map(table.split(/\r?\n/).filter((l) => l.startsWith('|')).map((l) => {
    const cells = l.split(/(?<!\\)\|/).map((c) => c.trim().replaceAll('\\|', '|'));
    return [cells[1], { state: cells[4], evidence: cells[5] ?? '' }];
  }));
}

// What ouroboros noted behind a part when it moved it. The step's own evidence may have changed since.
const MOVED_NOTE = /\. (?:(?:(?:Waits for|Look again by)[^`]*)?Step `[^`]+` on `[^`]+`(?:: do it there, not here)?|It was to be step `.*|The work is done, so don't do it again.*)$/;
const plain = (said) => said.replace(/[^\p{L}\p{N}]+/gu, ' ').trim().toLowerCase();

/** The asks ouroboros moved to this card, but for those that `## Asked for` has by now, which names the old record, and those that
 *  ended and that the person knows the end of. */
function movedOn(card, text, askedFor) {
  const steps = stepsOf(text);
  return [...text.matchAll(/^## (?:The ask|Asked earlier: (.*?))[ \t]*\r?\n([\s\S]*?)(?=^## |$(?![\s\S]))/gm)].flatMap(([, title = '', said]) => {
    const field = (k) => new RegExp(`^- ${k}: (.*)$`, 'm').exec(said)?.[1].trim();
    const record = /^`([^`]+)`$/.exec(field('Old record') ?? '')?.[1];
    if (!record || askedFor.includes(record)) return [];
    const quoted = [...said.matchAll(/^> ?(.*)$/gm)].map((m) => m[1].trim()).join('\n').trim();
    // Without a quote the card had the words already: as an entry of its own, or somewhere that can't be told from other text.
    if (!quoted && plain(title) && plain(askedFor).includes(plain(title))) return [];
    const words = quoted || title || field("What I said I'd do");
    const parts = [...said.matchAll(/^- `([^`]+)`: (.*)$/gm)].map(([, step, part]) => {
      const { state, evidence } = steps.get(step) ?? {}, told = `. ${evidence}`, own = part.trim();
      const bare = evidence && own.endsWith(told) ? own.slice(0, -told.length) : own.replace(MOVED_NOTE, '');
      return { step, ...withIssues({ text: bare.replace(/ \(also `[^`]+`\)$/, ''), done: OVER.includes(state) }, steps.get(step)) };
    });
    const untold = parts.some((p) => /^tell-the-person(-\d+)?$/.test(p.step) && !p.done);
    if (!words || (field('How it ended') && !untold)) return [];
    return [{ id: idOf(card, record), by: field('Who') ?? '', asked: Date.parse(field('When')) || null, words, parts: parts.map(({ step, ...p }) => p) }];
  });
}

/** What a card says was asked: `{ status, changed, asks: [{ id, by, words, asked, parts: [{ text, done, on }] }] }`, `by` as the card names them
 *  and `on` the issues and pull requests that an open part's step is done in, if it names any.
 *  The id comes from the card and the entry's first line or old record, so every Mac with the card gives it the same one. */
export function asksOn({ card, text }) {
  const section = /^## Asked for[ \t]*\r?\n([\s\S]*?)(?=^## |$(?![\s\S]))/m.exec(text)?.[1] ?? '';
  const asks = [], steps = stepsOf(text);
  let ask = null;
  for (const line of section.split(/\r?\n/)) {
    const head = /^- \*\*([^*]+?):\*\*\s*(.*)$/.exec(line);
    if (head) {
      ask = { id: idOf(card, line), by: askerOf(head[1]), asked: whenOf(head[1]), said: head[2], parts: [] };
      asks.push(ask);
    } else if (/^\S/.test(line)) {
      ask = null; // other text, which is not part of the entry above it
    } else if (ask && line.trim()) {
      const [, mark, part] = /^\s+[-*+] (?:\[(.)\]|Done:)\s+(.*)$/.exec(line) ?? [];
      if (part) ask.parts.push(withIssues({ text: partText(part), done: mark !== ' ' }, steps.get(/ \(`([^`]+)`\)/.exec(part)?.[1])));
      else if (!ask.parts.length && !/^\s+[-*+] /.test(line)) ask.said += `\n${line.trim()}`;
    }
  }
  return { ...frontOf(text), asks: [...asks.map(({ said, ...a }) => ({ ...a, words: wordsOf(said) })), ...movedOn(card, text, section)] };
}
