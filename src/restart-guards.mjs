// What a restart of the GitHub Copilot app could lose, read before and after it. Everything on disk (histories, worktrees,
// branches, uncommitted files, the database) survives a restart; compareStates checks that it did: same sessions, same
// worktrees (branch and `git status`), schedules re-armed and any that fell due have run, and unsent drafts back.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { loopState } from '@ouro.bot/shepherd';
import { hhmm, iso, problemsText, readJson, short, writeJson } from './recovery.mjs';

export const FRESH_MS = 24 * 3600000;
// A schedule that fell due around a restart runs once the app gets to it: within 20 minutes of a restart with many sessions
// (#2032). It has this long from when it was due, or from when the app came back if that is later, before it counts as missed.
export const CATCH_UP_MS = 30 * 60000;
const AWAIT = /ask_user|user_input|exit_plan|plan_approval|elicitation|permission|ask_question/i;
const parse = (l) => { try { return JSON.parse(l); } catch { return null; } };

// Requests in a session's history that were opened and never closed since the session last started or resumed.
// Returns { waits: [what], tools: [what] }. A stop by the person (abort) or a shutdown closes everything.
export function openRequests(lines) {
  let open = new Map();
  for (const l of lines) {
    if (!l) continue;
    const e = parse(l);
    if (!e) continue;
    const d = e.data || {};
    if (e.type === 'session.start' || e.type === 'session.resume' || e.type === 'session.shutdown' || (e.type === 'abort' && (!d.reason || d.reason === 'user_initiated'))) { open = new Map(); continue; }
    if (e.type === 'tool.execution_start') open.set(`t:${d.toolCallId}`, { kind: AWAIT.test(d.toolName || '') ? 'wait' : 'tool', what: d.toolName || 'tool' });
    else if (e.type === 'tool.execution_complete') open.delete(`t:${d.toolCallId}`);
    else if (/\.requested$/.test(e.type || '')) {
      const key = `r:${d.requestId || d.toolCallId || e.id}`;
      const what = e.type.replace(/\.requested$/, '');
      open.set(key, { kind: AWAIT.test(e.type) || AWAIT.test(d.toolName || '') ? 'wait' : 'tool', what: d.toolName ? `${what} ${d.toolName}` : what });
    } else if (/\.(completed|resolved|cancelled|responded)$/.test(e.type || '')) open.delete(`r:${d.requestId || d.toolCallId || ''}`);
  }
  const v = [...open.values()];
  return { waits: v.filter((x) => x.kind === 'wait').map((x) => x.what), tools: v.filter((x) => x.kind === 'tool').map((x) => x.what) };
}

// The shells and background agents a session is still waiting on (Shepherd's loop reading, named for the guard). Shepherd names them
// only for a turn that ended by itself, so any other ending (a finished task, a person's stop) is read again as if its turn had
// just ended. What was running when the app shut the session down is dead by then, so that reading starts after it.
const TURN_ENDED = ['user.message', 'assistant.message', 'assistant.turn_end'].map((type) => JSON.stringify({ type, data: {} }));
export const backgroundOf = (lines) => {
  const waiting = (v) => (v.working && /^waiting on (.+)$/.exec(v.why || '')?.[1].split(', ')) || null;
  const last = loopState(lines);
  if (waiting(last) || last.why === 'its turn had ended') return waiting(last) || [];
  const shut = lines.findLastIndex((l) => l && /"session\.shutdown"/.test(l) && parse(l)?.type === 'session.shutdown');
  return waiting(loopState([...lines.slice(shut + 1), ...TURN_ENDED])) || [];
};

// Words for something still to come, in what an agent said last. English only.
const CLOCK = /\b(?:at|by|until|after|before) \d[\d:.]*(?= ?(?:[ap]m|UTC|GMT|[PMCE][SD]?T|CES?T|BST|o['’]clock|today)\b|\W*$|[,;)]| (?:and|to|on|or|for|if|with)\b)|\bin \d+ ?(?:s|m|h|d|sec|min|hrs?|(?:more )?(?:second|minute|hour|day|week|month)s?)\b|\b\d{1,2}(?::\d\d)? ?[ap]m\b|\b\d{1,2}:\d\d\b|\b(?:tomorrow|tonight|noon|midnight)\b|\bthis (?:morning|afternoon|evening|week|weekend)\b|\bin the (?:morning|afternoon|evening)\b|\b(?:mon|tues|wednes|thurs|fri|satur|sun)day\b|\bin (?:an?|one|two|three|a few|a couple of) (?:\w+ )?(?:second|minute|hour|day|week|month|while|bit|moment)s?\b/i;
const EVENT = /\b(?:when|once(?! more)|as soon as|until)\b/i;
const LATER = /\b(?:later|soon|again|next|after|every (?:\d|\w*(?:minute|hour|day|week|morning|evening|night)))\b/i;
const TELL = /\b(?:tell|update|message|ping|notify) you\b|\blet you know\b|\b(?:post|report|send|share) (?:back|the (?:result|outcome))/i;
const PROMISE = /\b(?:I|we)(?:['’]ll| will|['’]m going to| am going to|['’]re going to| are going to| plan to| intend to)\b(?! (?:not|never)\b)|^\W*will (?!not\b|never\b)|\b(?:I|we)\b.*\band (?:then )?will (?!not\b|never\b)/i;
const WATCHING = /\b(?:I['’]m|I am|we['’]re|we are)(?: \w+)? (?:watching|monitoring|polling|holding)\b|\b(?:I|we)(?:['’]ve| have)? (?:set|started|left|scheduled|have)(?: up)? (?:an?|the|my|our) (?:(?!for\b|of\b|in\b)[\w-]+ ){0,2}(?:watch|watcher|timer|reminder|alarm)\b(?! (?:code|test|class|function|module)s?\b)|\bwatch(?:er)? is (?:still )?running\b|\bleft (?:the|a) (?:watch|watcher|timer) (?:on|running)\b/i;
const HELD = /(?:^\W*|\b(?:I|we|it|this|(?:PR|pull request|release|merge|fix|change|branch)(?: #?\d+)?) )(?:won['’]t|will not|can['’]t|cannot|can not)\b(?! (?:crash|fail|hang) before [\w -]+ any ?more(?:[.!,]|$)).*\b(?:until|before|without)\b/i;
const OUTSIDE = /\b(?:reviews?|reviewer|approvals?|approves?|releases?|merges?|CI|checks|deploy|you|your|vendor|answer|reply)\b|#\d/i; // what an agent waits for, not what code does
const SCREEN = /\b(?:page|dialog|button|app|window|screen|form|field|menu)\b/i;
const HELD_BY = /\b(?:won['’]t|will not|can['’]t|cannot|can not)\b.*\buntil\b(.*)/i;
const NEXT = /\bnext (?:update|look|check|report)\b/i;
const NEXT_EVENT = /\bnext (?:update|look|check|report)(?: from me)?(?: is| comes| will (?:be|come))?[:,]? (?:when|once|as soon as|until|after)\b/i;
const RETURN = /^\W*(?:back(?! (?:to|on)\b(?! (?:this|it|that|the)\b| #\d))|looking|checking|retrying|returning|reporting|resuming|continuing)\b/i;
const WILL = /\bwill (?:look|check|retry|report|follow up|come back|be back|resume|revisit|try|start|ship|merge)\b/i;
const SCHEDULED = /^\W*(?:let me (?:check|look|retry|follow up)|(?:(?:(?:an?|the) )?(?:reminder|alarm|timer)(?: is)? set|set (?:an?|the|my) (?:reminder|alarm|timer)) for|(?:the (?:[\w-]+ ){0,2})?(?:CI|checks?|tests?|build) will run)\b/i;
// "Nothing more to do until the certificate arrives": what follows is still to come. "Nothing happens until you click" is how a thing works.
const IDLE_UNTIL = /^\W*(?:there is |there['’]s )?nothing (?:(?:more|else|left|further) )*(?:(?:for (?:me|us)|I can|we can|here) )?(?:to )?do\b.*\buntil\b/i;
const WAITS = /\b(?:waiting|awaiting) (?:for|on|until)\b|\bawaiting\b|\bpending\b|\bblocked (?:on|by)\b|\b(?:on hold|parked) until\b|^\W*paused until\b|\b(?:CI|checks?|tests?|build|release|deploy(?:ment)?|rollout) (?:is|are) still (?:running|going|building|under ?way|in progress)\b|\bstill to come\b|(?:^\W*|\bbut |\b(?:have|has|need|needs|left|is) to |\bplease |['’]ll |\bwill |\b(?:I|we) (?:\w+ )?)wait (?:for|on|until)\b|\bwaits (?:for|on)\b(?=.*\b(?:you|your|review|approval|release|merge|CI|checks?|answer|reply)\b)/gi;
// An offer or a closing remark: nothing is to come unless it also names a time, an event or news to give.
const IF_WANTED = /^\W*if you(?:['’]d)? (?:want|need|like|prefer|wish)\b/i;
const OFFER = /\bif you\b|\blet me know\b|\bsay the word\b|\bhappy to\b/i;
const CLOSING = /\b(?:['’]ll|will|going to) (?:stop|end) (?:here|there)\b|\b(?:['’]ll|will|going to) (?:leave|(?:mark|call|consider)\b.*\b(?:done|complete|completed|finished|closed|resolved))\b/i;
// Before a wait's words: there is none ("no checks are pending") or it is over ("it was only waiting"). After them: "pending: none".
const NO_WAIT = /(?:\b(?:nothing|none|nobody|no one)(?: (?!but\b)[\w'’]+){0,3}|(?:\b(?:no longer|not|never)|(?:is|are|do|does)n['’]t)(?: (?:currently|now|actually|just|still|really))?|(?<![\d.])0(?: \w+){0,2}|\b(?:no|zero|any)(?: \w+){0,2}|\b(?:was|were|been|stopped|kept)(?: (?:only|just))?) $/i;
const DONE_WAIT = String.raw`(?:done|complete|finished|passed|green|succeeded|approved|merged|released|shipped)`;
const NONE_AFTER = new RegExp(String.raw`^(?:[^.:]{0,20}:)?\s*(?:none|nothing|nobody|no one|no|0|n\/a)(?=[.!;,]?\s*$|[.!;,]\s)|^[^.:]{0,20}:\s*${DONE_WAIT}(?:\s+and\s+${DONE_WAIT})*[.!]?\s*$`, 'i');
// "the pending badge", "tests for pending jobs": the word describes a thing that was built, not a wait.
const BUILT = /^\W*\w+ed\b[^,;:]*\b(?:the|an?|this|that|its|for|of|with|to|in|on|about) $/i;
const REPAIRED = /^\W*(?:fixed|resolved|handled|removed|added|tested|covered|documented|cleared|unblocked)\b(?!.*\b(?:and|but|while|still)\b)[^,;:]* $/i;
const LEFT_WITH = /^\W*(?:opened|merged|pushed|left|submitted|finished)\b.*\bwith $/i;
const MANY = /\b(?:users|people|customers|clients|jobs|requests|calls|threads|workers)\b/i;
const THING = /\b(?:the|an?|this|that|its) $/i;

// Whether later work or the closing summary settles words that were still to come. The next step ("I'll run the tests now") is
// settled by any work. Anything else is settled only by a clause of the summary that says the step was done or the awaited thing
// happened; a denial ("not released yet") or another pull request's number settles nothing, and a time of day is never settled.
const SHORT = /\bin (?:\d+|an?|one|two|a few|a couple of) (?:second|minute|moment)s?\b/gi;
const AFTER_WORK = /\bafter (?:the |a )?(deploy|review)\b/i;
const LATER_ON = /\blater\b|(?<!\bas )\bsoon\b|\bafter (?:the |a |your |my )?(?:next )?(?:release|merge|deploy|review|rollout|launch|lunch|dinner|breakfast|meeting|weekend|holidays?|call)\b|\bafter you\b|\bevery (?:\d|\w*(?:minute|hour|day|week|morning|evening|night))|\bnext (?:week|month|morning|time)\b|\bleave\b.*\brunning\b/i;
// Somebody by name, or the vendor and the like: "after Sam looks", "when Sam answers". Not CI or PR, which have no small letters.
const SOMEBODY = /\b(?:after|when|once|until|as soon as|for) (?:[A-Z][a-z]+\b(?! (?:tests?|checks|builds?|CI|lint|jobs?|releases?|deploys?|deployments?)\b)|(?:the|a|our|your) (?:vendor|customer|client|reviewer|owner|team|user))\b/;
// "after it ships" waits for something outside; "after that" and "after this edit" only order the agent's own steps.
const AFTER = /\bafter (?!(?:that|this|these|those|\w+ing)\b)(?=.*\b(?:is|are|has|ships?|lands?|pass(?:es)?|signs?|approv\w*|reviews?|releases?|merges?|deploys?|CI|checks|tests|build)\b)/i;
const PART = /\b(?:rest|remaining|remainder|others?|first|second|half|part|some)\b/i; // half a job done is not the job
const STAYS = /\b(?:tell|update|message|ping|notify|keep) you\b|\blet you know\b|\bfollow(?:ing)? up\b|\b(?:come|check|report|be) back\b|\brevisit\b|\bkeep (?:an eye|watching|monitoring|checking)\b/i;
const OPEN = /\b(?:not|never|no|none|nothing|nobody|yet|still|pending|CI(?: checks?)? (?:(?:is|are) )?queued|in progress|waiting|awaiting|until|once|when|before|will|to be|(?:can|could|may|might|should|must)(?: \w+)? be|is being|opened|started|created|filed)\b|n['’]t\b/i;
const HAPPENED = /\b(?:pass(?:ed|es)?|green|clean|finished|completed?|done|succeeded|landed|out|live|ready|answered|replied|confirmed|agreed)\b/i;
const VAGUE = /^(?:look|check|verify|test|validate|confirm|review|set|see|be|come|go|keep|have|get|do|run|tell|update|let|follow|try|wait|then|also|now|report|post|share|send)$/i;
const PAST = { write: 'wrote|written', send: 'sent', build: 'built', make: 'made', split: 'split', cut: 'cut', set: 'set' };
const did = (verb) => new RegExp(`\\b(?:${PAST[verb] || `${verb.replace(/e$/, '').replace(/y$/, '(?:y|i)')}\\w?ed`})\\b`, 'i');
const RELEASED = /\b(?:released|shipped|published|deployed|live)\b|\b(?:it|release|rollout|deploy(?:ment)?|version|v?\d[\d.]*)(?: v?\d[\d.]*)?(?:['’]s| is| has gone| went)(?: now| finally)? out\b(?! of\b)/i, MERGED = /\bmerged\b/i;
const CI_PASSED = /\bCI(?: checks?)?:? (?:is |has |have )?(?:passed|green|succeeded|completed successfully)\b/i;
const CI_FINISHED = /\bCI(?: checks?)?:? (?:is |has |have )?(?:finished|completed?|done)\b/i;
const STARTED = /\b(?:server|app) (?:is (?:now )?(?:ready|up)|started)\b/i;
const NOT_STARTED = /\b(?:failed to start|startup failed|(?:server|app) (?:is (?:still )?(?:down|not up|starting)|didn['’]t start))\b/i;
// "Reviewed the code and opened the PR" describes the author's work, not a reply from a reviewer.
const REVIEWED = /\bapproved\b|^(?!(?:(?:I|we)(?:['’]ve| have)? )?(?:just |already )?reviewed (?!by\b)\w).*\breviewed\b/i;
const CHECKS = [/\b(?:CI|checks?|build|tests?|lint)\b/i, [RELEASED, MERGED, /^(?!.*\blocal).*\b(?:CI|checks?|tests|build)\b.*\b(?:pass(?:ed|es)?|green|succeeded)\b/i]];
// What is awaited, and what says that it happened. A release or a merge had to pass the checks and the review first.
const THINGS = [
  [/\b(?:releas\w*|ships?|deploy\w*|publish\w*|rollout|is out)\b/i, [RELEASED]],
  [/\bapprov\w*\b/i, [RELEASED, MERGED, /\bapproved\b/i]],
  [/\breview\w*\b/i, [RELEASED, MERGED, REVIEWED]],
  CHECKS,
  [/\b(?:merged?|merges|lands?)\b/i, [RELEASED, MERGED]],
];
const COMMON = new Set('the and for with this that its his her our your from until once when after soon still waiting awaiting pending blocked will all any out finish finishes finished complete completes done pass passes ready going running parked paused nothing more'.split(' '));
function settled(s, worked, summary, said) {
  const rest = s.replace(SHORT, ''), watching = WATCHING.test(s), event = EVENT.exec(s) || AFTER.exec(s), waits = !!s.match(WAITS);
  const person = SOMEBODY.exec(s), after = AFTER_WORK.exec(s);
  if (CLOCK.test(rest) || LATER_ON.test(s.replace(AFTER_WORK, '')) || STAYS.test(s) || (person && /\bafter\b/i.test(s))) return false;
  const announced = PROMISE.test(s) && /(?:['’]ll|\bwill|going to|plan to|intend to) (?:now |then |also )?(\w+)/i.exec(s);
  const step = announced && announced[1].toLowerCase();
  if (step && worked && !waits && !event && !watching && rest === s && (summary || !TELL.test(s))) return true;
  // What the agent had already reported, in this sentence or another, is not the news it waited for.
  const start = Math.min(...[s.search(PROMISE), s.search(WAITS), event?.index ?? -1, s.length].filter((n) => n >= 0));
  const reported = said.replace(s, s.slice(0, start));
  const news = (re, c) => re.test(c) && (!re.test(reported) || (c.match(/#\d+/g) || []).some((x) => !new RegExp(`${x}\\b`).test(reported)));
  const refs = s.slice(start).match(/#\d+/g) || s.match(/#\d+/g) || [];
  // A bare result can refer back to the PR. A different subject ("merged the docs fix") cannot.
  const matches = (c) => refs.every((x) => new RegExp(`${x}\\b`).test(c)) ||
    (!/#\d/.test(summary) && /^(?:merged|released|approved|(?:CI|checks|tests):? (?:passed|green))$/i.test(c));
  const good = summary.replace(/(?::|\bwith)\s+no changes needed\b/gi, '')
    .replace(/\b(?:(?:with )?(?:no|zero|0)|without(?: any)?) (?:failures|errors|problems|regressions|warnings|conflicts)\b/gi, '')
    .replace(/\bopened (PR #\d+:)\s*(?=CI\b)/gi, '$1 ');
  const parts = good.split(/[.!?;,\n]\s*|\s(?:and|but)\s|\s[-–—]\s/).map((c) => c.trim());
  const clauses = parts.filter((c) => c && !OPEN.test(c) && !(/\bCI\b/i.test(c) && /\blocal(?:ly)?\b/i.test(c))
    && !reported.toLowerCase().includes(c.toLowerCase()) && matches(c));
  const reports = (re) => clauses.some((c) => news(re, c));
  const awaited = event ? s.slice(event.index) : s;
  const startupWait = /^(?:still )?waiting for (?:the )?server to start[.!]?$/i.test(s);
  const startup = /^(?:when|once|as soon as) (?:the )?(server|app) (?:starts|is (?:up|ready))[.!]?$/i.exec(awaited);
  if (startupWait || startup) {
    const target = startupWait ? 'server' : startup[1].toLowerCase();
    const last = parts.findLast((c) => {
      const subject = /\b(server|app)\b/i.exec(c);
      return (!subject || subject[1].toLowerCase() === target) && (NOT_STARTED.test(c) || STARTED.test(c));
    });
    if (last && NOT_STARTED.test(last)) return false;
    if (startupWait && reports(/^fixed$/i) && reports(/^tested$/i)) return true;
  }
  if (/\b(?:sub)?agents to finish[.!]?$/i.test(s) && reports(/\ball (?:\w+ )?reviews (?:are )?in$/i)) return true;
  // Match the action and its object. For "after", the action must follow the event, not precede it.
  if (after || (startup && step)) {
    if (!announced || watching || !event || event.index < announced.index) return false;
    const object = s.slice(announced.index + announced[0].length, event.index).trimEnd();
    if (!/^(?: [\w-]{1,64}){0,8}$/.test(object)) return false;
    const done = new RegExp(`^(?:(?:I|we)(?:['’]ve| have)? )?(?:then |successfully )?${did(step).source}${object}(?: at start(?:up)?)?$`, 'i');
    if (!after) return reports(done);
    const prerequisite = did(after[1].toLowerCase());
    if (clauses.some((c) => {
      const [result, earlier] = c.split(/\s+after\s+/i);
      return earlier && news(prerequisite, earlier) && news(done, result);
    })) return true;
    const at = clauses.findIndex((c) => news(prerequisite, c));
    return at >= 0 && clauses.slice(at + 1).some((c) => news(done, c));
  }
  if (step && !VAGUE.test(step) && !watching && clauses.some((c) => news(did(step), c) && PART.exec(s)?.[0] === PART.exec(c)?.[0])) return true;
  if (person) {
    const act = /^(?:['’]s (?:\w+ (?=\w))?| (?:to )?)(\w+)/.exec(s.slice(person.index + person[0].length))?.[1].toLowerCase();
    const thing = act && THINGS.find(([what]) => what.test(act));
    const name = new RegExp(`\\b${person[0].split(' ').pop()}\\b`, 'i');
    return clauses.some((c) => (name.test(c) && (HAPPENED.test(c) || /\b(?:looked|approved|reviewed|signed off)\b/i.test(c)))
      || (thing && thing !== CHECKS && thing[1].some((re) => news(re, c))) || (act && !VAGUE.test(act) && news(did(act), c)));
  }
  const thing = THINGS.find(([what]) => what.test(awaited)) || (event ? THINGS.find(([what]) => what.test(s)) : undefined);
  // Tests alone can finish a test wait, but don't show that a promised CI trigger has fired.
  if (thing === CHECKS && event && /\bCI\b/i.test(awaited)) {
    return reports(MERGED) || reports(RELEASED) || reports(CI_PASSED) || (/\b(?:(?:finish|complete)\w*|done)\b/i.test(awaited) && reports(CI_FINISHED));
  }
  if (thing?.[1].some(reports)) return true;
  const named = (awaited.toLowerCase().match(/[a-z]{3,}|\bci\b/g) || []).filter((w) => !COMMON.has(w)).map((w) => w.replace(/s$/, ''));
  if (!thing || thing === CHECKS) {
    if (clauses.some((c) => named.some((w) => (new RegExp(`\\b${w}`, 'i').test(c) && HAPPENED.test(c)) || (!thing && w.length > 4 && did(w).test(c))))) return true;
  }
  return !thing && !waits && !event && !watching && rest !== s && clauses.some((c) => news(RELEASED, c) || news(MERGED, c));
}

function toCome(sentence) {
  const s = sentence.replace(/"[^"\n]{0,120}"|“[^”\n]{0,120}”/g, '""');
  const clock = CLOCK.test(s), later = clock || EVENT.test(s) || LATER.test(s);
  if (PROMISE.test(s) && (later || (TELL.test(s) && !IF_WANTED.test(s)) || !(OFFER.test(s) || CLOSING.test(s)))) return true;
  if (WATCHING.test(s) || HELD.test(s) || (clock && (NEXT.test(s) || SCHEDULED.test(s))) || NEXT_EVENT.test(s) || IDLE_UNTIL.test(s)) return true;
  const until = HELD_BY.exec(s)?.[1];
  if (until && !/\byou (?:can|won)/i.test(s) && !(SCREEN.test(s) && !/\b(?:go out|ship|be (?:released|published|merged))\b/i.test(s)) && (OUTSIDE.test(until) || CLOCK.test(until))) return true;
  const layout = /^\W*(?:back|returning) to (?:the )?(?:\w+ )?layout when (?:the )?(?:app )?(?:window|screen|page)\b/i.test(s) && !OUTSIDE.test(s);
  if ((RETURN.test(s) && (clock || (!layout && EVENT.test(s)) || /\b(?:again|later)\b/i.test(s))) || (WILL.test(s) && CLOCK.test(s.replace(/\bin (?:\d+|an?|a few) (?:milli)?seconds?\b/gi, '')))) return true;
  return [...s.matchAll(WAITS)].some((m) => {
    const before = s.slice(0, m.index), after = s.slice(m.index + m[0].length);
    if (NONE_AFTER.test(after)) return false;
    if (/^but /i.test(m[0]) || /\b(?:has|have) been $/i.test(before)) return true;
    if (LEFT_WITH.test(before) && OUTSIDE.test(after.trim().split(/\s+/).slice(0, 2).join(' '))) return true;
    if (/^blocked by$/i.test(m[0]) && (MANY.test(before) || /^ design(?: now)?[.!?]?$/.test(after))) return false;
    if (/^(?:blocked|a?waiting)\b/i.test(m[0]) && REPAIRED.test(before) && !OUTSIDE.test(after)) return false;
    if (/^pending$/i.test(m[0]) && (BUILT.test(before) || (THING.test(before) && !later && !/\b(?:only|still|left|remains?|remaining)\b/i.test(s)))) return false;
    return !NO_WAIT.test(before);
  });
}

// A wait for news from outside goes on while the agent does something else, so it is kept across turns with what it is about. A
// build or a test ends by itself, a time of day or the agent's own next step is over by then, and the clean-up keeps a session
// whose own pull request is open whatever it says, so a wait for a review or a merge needs no keeping here.
// The newest words about the awaited thing decide: naming it settles the wait, unless they say it is still to come. Words about
// anything else settle nothing, and a wait for "you" ends when a person writes.
const OURS = String.raw`(?:it|this|that|the (?:new )?(?:fix|change|feature|version|build|app|package|update))`;
const SHIPS = new RegExp([String.raw`\b(?:releas\w*|${OURS}(?:['’]s| is| was| went| has gone)?(?: now| finally)? (?:out|live|available|shipped|published))\b`,
  String.raw`^(?:shipped|published)(?:$| (?:${OURS}|in|to|on|today|v?\d)\b)`, String.raw`\binstalled (?:v?\d|${OURS})`, String.raw`\bv\d+\.\d+\.\d+\b|\b(?:v\d[\d.]*|\d+\.\d+\.\d+)(?: is| was| went| has| shipped)\b`].join('|'), 'i');
const NEWS = [[/\b(?:releas\w*|ships?|publish\w*|is out)\b/i, SHIPS], [/\b(?:deploy\w*|rollout)\b/i, /\b(?:deploy\w*|roll(?:ed |s |ing )?-?out|live)\b/i]];
const PARTS = /\brelease (?:notes?|branch\w*|scripts?|workflows?|process|checklists?|jobs?|pages?|tests?)\b|\bdocs (?:page|site)s?\b.*/gi; // work on these is not the release
const ANSWERS = /^(?:['’]s)? (?:to )?(?:\w+ )?(?:answer|repl|approv|confirm|decid|respond|sign|look)/i;
const APPROVER = /\b((?!Waiting|Awaiting|Pending|Blocked|Parked)[A-Z][a-z]+|vendor|customer|client|owner)(?:['’]s)? approval\b|\bapproval (?:from|by) (?:the |our )?(?!you)(\w+)/;
const ANSWERED = String.raw`(?:answer|repl|approv|confirm|respond|reject|declin|accept|sign)(?:ed|ied)|said|sent|came back|got back|says`;
const ARRIVES = /\b(?:for|until|when|once|as soon as|after) (?:the|an?|our) (?:[\w-]+ ){0,2}?([\w-]{3,}) (?:to )?(?:arrives?|comes?|is (?:issued|ready|here|back))\b/i;
const STILL_OPEN = /^(?:let me|let['’]s|\w+ing)\b|\b(?:not|never|still|yet|until|waiting|awaiting|pending|once|when|will)\b|n['’]t\b|['’]ll\b/i;
const DROPPED = /\b(?:no longer|not|stopped|(?:is|am|are)n['’]t) (?:waiting|needed|blocked)\b|\b(?:cancell?ed|abandoned|called off)\b/i;
const NOTHING_LEFT = /^(?:so )?(?:there is |there['’]s )?nothing (?:else |more )?(?:is |was )?(?:left|outstanding|remains|pending|to do)(?: (?:to do|here|for me|now))*$|^everything(?:['’]s| is) (?:now )?(?:done|finished|complete)$|^(?:(?:it|that)['’]s |we['’]re )?all done$/i;
const CALLED_OFF = /^(?:(?:ok(?:ay)?|please|you can|just) )*(?:never ?mind\b.*|stop(?: here| now| it| waiting\b.*)?|(?:close|wrap)(?: it| this)? (?:out|up)|forget (?:it|that|about it)|we['’]re done|cancel (?:it|that))(?: now| please)?$/i;
const WAITS_KEPT = 20; // the newest: each later message is held against every one
function outside(clause) {
  const s = clause.replace(/"[^"\n]{0,120}"|“[^”\n]{0,120}”/g, '""');
  const event = EVENT.exec(s) || AFTER.exec(s) || AFTER_WORK.exec(s);
  const awaited = (event ? s.slice(event.index) : s.slice(Math.max(0, s.search(WAITS)))).replace(PARTS, '');
  if (CHECKS[0].test(awaited) || CLOCK.test(s) || LATER_ON.test(s.replace(/\bafter (?:(?:the |a |your |my )?(?:next )?(?:release|deploy|rollout)|you)\b/gi, ''))) return null;
  const promised = /(?:['’]ll|\bwill|going to) (?:then |also )?(\w+)(?: (?:the |a |an |my |your )?([\w-]+))?/i.exec(event ? s.slice(0, event.index) : '');
  const object = promised?.[2] && !/^(?:it|this|that|them|again|on|in)$/i.test(promised[2]) ? String.raw`\b.*\b${promised[2]}\b` : String.raw`(?:$| (?:it|this|that|them|on|in|everything)\b)`;
  const wait = { step: promised && new RegExp(`^(?:(?:I|we)(?:['’]ve| have)? )?${did(promised[1].toLowerCase()).source}${object}`, 'i') };
  const approver = APPROVER.exec(awaited), person = SOMEBODY.exec(awaited);
  const who = approver ? approver[1] || approver[2] : person && ANSWERS.test(awaited.slice(person.index + person[0].length)) ? person[0].split(' ').pop() : null;
  if (who && !/^(?:users?|reviewer)$/i.test(who)) return /#\d|\b(?:PR|pull request)\b/.test(awaited) ? null : { ...wait, key: who.toLowerCase(), about: new RegExp(String.raw`\b(?:${who}|they|he|she)\b.*\b(?:${ANSWERED})\b`, 'i') };
  if (/\b(?:you|your)\b|\bapprov(?:al|ed?)\b/i.test(awaited)) return { ...wait, key: 'you', yours: true, about: /\b(?:you|your|approv\w*)\b/i };
  const thing = NEWS.findIndex(([what]) => what.test(awaited));
  if (thing >= 0) return { ...wait, key: `${thing}`, about: NEWS[thing][1] };
  const arrives = ARRIVES.exec(awaited)?.[1];
  return arrives && !/^review/i.test(arrives) ? { ...wait, key: arrives.toLowerCase(), about: new RegExp(String.raw`\b${arrives.replace(/s$/, '')}`, 'i') } : null;
}
const clausesOf = (said) => plainOf(said).split(/[!?;,\n]\s*|\.(?:\s+|$)|\s(?:and|but|so)\s|\s[-–—]\s/).map((c) => c.replace(PARTS, '').trim()).filter(Boolean);
const settles = (wait, c) => NOTHING_LEFT.test(c) || wait.step?.test(c) || (wait.about.test(c) && (!STILL_OPEN.test(c) || DROPPED.test(c)));

const plainOf = (said) => said.replace(/```[\s\S]*?(?:```|$)/g, '\n').replace(/^\s*>.*$/gm, '').replace(/[`*_]/g, '');
// Every clause still to come in `said`, with the sentence it is in.
function* comingIn(said, over = () => false, first = () => true) {
  const plain = plainOf(said);
  for (const sentence of plain.split(/(?<=[.!?])\s+|\n/)) {
    for (const clause of IF_WANTED.test(sentence) ? sentence.split(/;\s*/) : sentence.split(/;\s*|\s[-–—]+\s/)) {
      if (first(clause) && toCome(clause) && !over(clause, plain)) yield { clause, sentence: sentence.trim().slice(0, 160) };
    }
  }
}

// What the agent last said is still to come ("I'll look at 9am", "waiting for the release"), as its own words, or null. Such a
// wait leaves nothing else behind, so unclear words count: a wrong one keeps a session open, a missed one loses what somebody was
// promised. What settles them later: `settled`, and any summary of a later turn. A wait for news from outside also outlives later
// turns that say nothing of it (`outside`, `settles`): "Merged the docs fix" does not bring the release.
export function promiseOf(lines) {
  let text = '', summary = '', older = false, worked = false, waits = [];
  const keep = () => {
    for (const [said, over] of [[text, (c, plain) => settled(c, worked, summary, plain)], [summary]]) {
      if (!said) continue;
      let wait;
      for (const { sentence } of comingIn(said, over, (c) => (wait = outside(c)))) waits = [...waits.filter((w) => w.key !== wait.key), { ...wait, sentence }].slice(-WAITS_KEPT);
    }
  };
  const hear = (said) => {
    if (!waits.length) return;
    const clauses = clausesOf(said);
    waits = waits.filter((w) => !clauses.some((c) => settles(w, c)));
  };
  // A person who names the awaited thing is answered by the last words of that turn, which decide even without naming it.
  const answered = () => { waits = waits.filter((w) => !w.raised || STILL_OPEN.test(plainOf(summary || text))).map((w) => ({ ...w, raised: false })); };
  const ended = () => !older && (!worked || summary);
  for (const l of lines) {
    if (!l || !/"(?:assistant\.message|session\.task_complete|user\.message|system\.notification|tool\.execution_start)"/.test(l)) continue;
    const e = parse(l);
    if (!e || e.agentId != null) continue;
    if (e.type === 'user.message') {
      if (!older) { answered(); keep(); }
      older = true;
      const asked = waits.length ? clausesOf(String(e.data?.content ?? '')) : [];
      waits = asked.some((c) => CALLED_OFF.test(c)) ? [] : waits.filter((w) => !w.yours).map((w) => (asked.some((c) => w.about.test(c)) ? { ...w, raised: true } : w));
    } else if (e.type === 'system.notification') { if (ended()) { answered(); keep(); } }
    else if (e.type === 'tool.execution_start' && e.data?.toolName !== 'task_complete') worked = true;
    else if (e.type === 'assistant.message' && String(e.data?.content ?? '').trim()) {
      if (ended()) keep(); // it ended a turn there, and something other than a person woke it
      text = String(e.data.content); summary = ''; older = worked = false;
      hear(text);
    } else if (e.type === 'session.task_complete' && String(e.data?.summary ?? '').trim()) {
      summary = String(e.data.summary); if (older) text = '';
      older = false; // a summary can be all it says in a turn
      hear(summary);
    }
  }
  for (const [said, over] of [[text, (c, plain) => settled(c, worked, summary, plain)], [summary]]) {
    for (const { sentence } of comingIn(said, over)) return sentence;
  }
  if (!older) answered();
  return waits[0]?.sentence ?? null;
}

// Queued messages the app never delivered: still in a `session-queued-restart-recovery:<id>` entry more than FRESH_MS after
// they were typed. They survive a restart, and nothing else reports them: on 2026-11-19 one
// typed on 11-12 was found still waiting. Returns [{ session, id, createdAt, text }].
export function staleQueued(rows, now) {
  const out = [];
  for (const r of rows || []) {
    if (!/^session-queued-restart-recovery:[0-9a-f-]{36}/.test(r.key)) continue;
    const o = typeof r.value === 'string' ? parse(r.value) : r.value;
    for (const m of Array.isArray(o?.messages) ? o.messages : []) {
      const t = Date.parse(m?.createdAt || '');
      if (t > 0 && now - t >= FRESH_MS) out.push({ session: idIn(r.key), id: m.messageId || `${idIn(r.key)}@${m.createdAt}`, createdAt: m.createdAt, text: String(m.text || '') });
    }
  }
  return out;
}

// A composer draft's text, whatever the key the web view stores it under.
export function draftText(value) {
  const o = typeof value === 'string' ? parse(value) : value;
  const s = o?.state ?? o;
  const t = s?.promptText ?? s?.text ?? s?.prompt ?? s?.draft ?? s?.content ?? '';
  return String(t).trim();
}

// The per-session composer drafts, which the app keeps inside one `workspace-tabs` entry (state.workspaceSessions[id]
// = { sessionId, draftPrompt, draftAttachments }) rather than under a key of their own: one { key, value } per unsent draft.
export function tabDrafts(rows) {
  const out = [];
  for (const r of rows || []) {
    if (r.key !== 'workspace-tabs') continue;
    const o = typeof r.value === 'string' ? parse(r.value) : r.value;
    for (const [id, w] of Object.entries(o?.state?.workspaceSessions || {})) {
      const text = String(w?.draftPrompt || '').trim();
      const files = Array.isArray(w?.draftAttachments) ? w.draftAttachments.length : 0;
      if (text || files) out.push({ key: `workspace-tabs draft ${w?.sessionId || id}`, value: { draft: text || `${files} attachment(s)` } });
    }
  }
  return out;
}

// Every unsent draft in the web view's localStorage rows, as { key, session, text } (text is the attachment count when only files).
export function draftsOf(rows) {
  if (rows == null) return null;
  return [...rows.filter((x) => /draft/i.test(x.key)), ...tabDrafts(rows)]
    .map((d) => ({ key: d.key, session: idIn(d.key), text: draftText(d.value) }))
    .filter((d) => d.text);
}

const idIn = (k) => (/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/.exec(k) || [null])[0];

// What must be the same before and after: sessions, each worktree's branch and uncommitted files, schedules armed.
// `st`: { sessions: [{ id, title, mode }], trees: { [id]: { path, branch, status } }, automations: [{ id, paused, next_run_at }],
// drafts: [{ key, session, text }] | null }. A draft that is back with other text was edited after the restart, which is fine.
// `restartedAt` (ms): when the app came back. Returns { ok, sessions, problems, catching_up: [{ id, due, until }] }, the last one
// being schedules that are due and still have time to run.
export function compareStates(before, after, { restartedAt = 0 } = {}) {
  const problems = [], catching_up = [];
  const have = new Map((after.sessions || []).map((s) => [s.id, s]));
  // A session archived since the snapshot, and the schedules it owned, left on purpose: not a restart problem.
  const archived = new Set(after.archived || []);
  for (const s of before.sessions || []) {
    const a = have.get(s.id);
    if (!a && archived.has(s.id)) continue;
    if (!a) { problems.push({ what: 'session-missing', session: s.id, why: `${short(s.id)} "${s.title || ''}" did not come back` }); continue; }
    if (s.mode !== a.mode) problems.push({ what: 'mode-changed', session: s.id, why: `${short(s.id)} mode ${s.mode} -> ${a.mode}` });
  }
  for (const [id, b] of Object.entries(before.trees || {})) {
    const a = after.trees?.[id];
    if (archived.has(id)) continue;
    if (!a) problems.push({ what: 'worktree-missing', session: id, why: `${short(id)}: worktree ${b.path} is gone` });
    else {
      if (a.branch !== b.branch) problems.push({ what: 'branch-changed', session: id, why: `${short(id)}: branch ${b.branch} -> ${a.branch}` });
      if (a.status !== b.status) problems.push({ what: 'files-changed', session: id, why: `${short(id)}: uncommitted files changed in ${b.path}` });
    }
  }
  const auto = new Map((after.automations || []).map((a) => [a.id, a]));
  for (const a of before.automations || []) {
    const n = auto.get(a.id);
    if (!n && archived.has(a.session_id)) continue;
    if (!n) problems.push({ what: 'schedule-missing', session: null, schedule: a.id, why: `schedule ${short(a.id)} is gone` });
    else if (!a.paused && !n.paused && !n.next_run_at) problems.push({ what: 'schedule-unarmed', session: null, schedule: a.id, why: `schedule ${short(a.id)} has no next run` });
    else if (!a.paused && n.paused) problems.push({ what: 'schedule-paused', session: null, schedule: a.id, why: `schedule ${short(a.id)} was paused by the restart` });
    else if (!a.paused && a.next_run_at && n.next_run_at === a.next_run_at && Date.parse(a.next_run_at) < Date.parse(after.at)) {
      const until = Math.max(Date.parse(a.next_run_at), restartedAt) + CATCH_UP_MS;
      if (Date.parse(after.at) >= until) problems.push(missed(a.id, a.next_run_at));
      else catching_up.push({ id: a.id, due: a.next_run_at, until: iso(until) });
    }
  }
  if (Array.isArray(before.drafts) && before.drafts.length) {
    if (!Array.isArray(after.drafts)) problems.push({ what: 'drafts-unreadable', session: null, why: `${before.drafts.length} draft(s) could not be checked: the app's localStorage could not be read` });
    else {
      const back = new Set(after.drafts.map((d) => d.key));
      for (const d of before.drafts) if (!back.has(d.key)) problems.push({ what: 'draft-lost', session: d.session, why: `the draft in ${d.session ? short(d.session) : d.key} did not come back (its text is kept in before.drafts)` });
    }
  }
  return { ok: problems.length === 0, sessions: (before.sessions || []).length, problems, catching_up };
}

const missed = (id, due) => ({ what: 'schedule-missed', session: null, why: `schedule ${short(id)} was due at ${due} and has not run` });

const run = (cmd, args, opts = {}) => spawnSync(cmd, args, { encoding: 'utf8', timeout: 30000, maxBuffer: 1 << 26, ...opts });
const SQLITE = '/usr/bin/sqlite3';
const ID_COLS = `SELECT s.id, s.title, s.mode, w.branch AS wbranch, wt.path AS path FROM sessions s LEFT JOIN workspaces w ON w.session_id = s.id LEFT JOIN worktrees wt ON wt.id = w.worktree_id WHERE s.archived_at IS NULL AND (w.id IS NULL OR w.archived_at IS NULL) AND (s.execution_location = 'local' OR s.execution_location IS NULL)`;

// The web view's localStorage, read from a copy of its files (the app keeps it open). Rows: { key, value }.
export function readLocalStorage(home = os.homedir()) {
  const root = path.join(home, 'Library', 'WebKit', 'com.github.githubapp', 'WebsiteData');
  const found = [];
  const walk = (d, depth = 0) => { if (depth > 8) return; let es = []; try { es = fs.readdirSync(d, { withFileTypes: true }); } catch { return; } for (const e of es) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p, depth + 1); else if (e.name === 'localstorage.sqlite3') found.push(p); } };
  walk(root);
  if (!found.length) return null;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-ls-'));
  try {
    const rows = [];
    for (const f of found) {
      const copy = path.join(tmp, `${rows.length}-${path.basename(f)}`);
      for (const sfx of ['', '-wal', '-shm']) { try { fs.copyFileSync(f + sfx, copy + sfx); } catch { /* the side files may not exist */ } }
      const r = run(SQLITE, ['-readonly', '-json', copy, 'SELECT key, hex(value) AS h FROM ItemTable']);
      if (r.status !== 0) return null;
      for (const x of r.stdout.trim() ? JSON.parse(r.stdout) : []) rows.push({ key: x.key, value: Buffer.from(x.h, 'hex').toString('utf16le') });
    }
    return rows;
  } catch { return null; } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

export const gitState = (dir) => {
  if (!dir || !fs.existsSync(dir)) return null;
  const b = run('/usr/bin/git', ['-C', dir, 'rev-parse', '--abbrev-ref', 'HEAD']);
  const s = run('/usr/bin/git', ['-C', dir, 'status', '--porcelain=v1', '-z', '--untracked-files=all']);
  if (b.status !== 0 || s.status !== 0) return null;
  return { path: dir, branch: b.stdout.trim(), status: crypto.createHash('sha1').update(s.stdout).digest('hex'), files: s.stdout.split('\0').filter(Boolean).length };
};

// The real reads. `app` is Shepherd's deps (sql, history); `localStorage` is injectable for tests.
export function realGuardDeps({ app, now = () => Date.now(), localStorage = readLocalStorage, git = gitState } = {}) {
  const rows = () => app.sql(ID_COLS);
  const state = async () => {
    const at = new Date(now()).toISOString(); // before the reads, which can take a while: later work counts as later
    const trees = {};
    const sessions = [];
    for (const r of await rows()) {
      sessions.push({ id: r.id, title: r.title, mode: r.mode || null });
      const g = r.path ? git(r.path) : null;
      if (g) trees[r.id] = g;
    }
    const automations = (await app.sql('SELECT id, session_id, owner_session_id, next_run_at, paused_at IS NOT NULL AS paused FROM session_automations')).map((a) => ({ ...a, paused: Boolean(a.paused) }));
    let drafts = null;
    try { drafts = draftsOf(localStorage()); } catch { drafts = null; }
    let archived = [];
    try { archived = (await app.sql('SELECT id FROM sessions WHERE archived_at IS NOT NULL')).map((r) => r.id); } catch { /* none known */ }
    return { at, sessions, trees, automations, drafts, archived };
  };
  return { state };
}

const TREE = new Set(['branch-changed', 'files-changed', 'worktree-missing']);
const SCHEDULE = new Set(['schedule-missing', 'schedule-paused', 'schedule-unarmed']);
const DID = /"type":"(?:assistant\.turn_start|tool\.execution_(?:start|complete))"/;
// Shepherd looks for a shell's end in everything the command printed, and counts one as running on its own only when it was started
// so. The tool's own word is its last line, above any text a hook adds, and by that a command that outlasted its wait runs on its own too.
const ownLine = (text) => { const last = text.trimEnd().split('\n').at(-1).trim(); return /^(?:<?shellId: |<command [^>]*shellId: |(?:no (?:such )?)?shell\b)/i.test(last) ? last : ''; };
const HOOK_TEXT = /\nTool "\w+" \w+\. Additional guidance from \w+ hooks:(?![\s\S]*\nTool "\w+" \w+\. Additional guidance from \w+ hooks:)/;
function toolsOwnWord(lines) {
  const out = [...lines], calls = new Map();
  lines.forEach((l, i) => {
    const e = l && l.includes('"tool.execution_') ? parse(l) : null, d = e?.data;
    if (e?.type === 'tool.execution_start' && ['bash', 'read_bash'].includes(d?.toolName)) calls.set(d.toolCallId, { e, i });
    const call = e?.type === 'tool.execution_complete' && calls.get(d?.toolCallId);
    if (!call) return;
    const said = String(d.result?.content ?? d.result ?? '');
    const word = ownLine(said) || ownLine(said.slice(0, Math.max(0, said.search(HOOK_TEXT))));
    out[i] = JSON.stringify({ ...e, data: { ...d, result: word } });
    if (call.e.data.toolName === 'bash' && /shellId: /.test(word)) out[call.i] = JSON.stringify({ ...call.e, data: { ...call.e.data, arguments: { ...call.e.data.arguments, mode: 'async' } } });
  });
  return out;
}

// At work after `since`, or with a command, shell or background agent under way then: the app closing can cut off its last word.
// What was left open before `appStarted` died with an earlier run of the app.
function workedSince(lines, since, appStarted) {
  if (lines.some((l) => l && DID.test(l.slice(0, 80)) && Date.parse(parse(l)?.timestamp || '') > since)) return true;
  const time = (l) => Date.parse(parse(l)?.timestamp || '');
  const upTo = lines.slice(0, lines.findLastIndex((l) => l && time(l) <= since) + 1);
  const then = appStarted ? upTo.slice(upTo.findLastIndex((l) => l && time(l) < appStarted) + 1) : upTo;
  return openRequests(then).tools.length > 0 || backgroundOf(toolsOwnWord(then)).length > 0;
}

// Compare a snapshot with the one at the quit. Sessions switch branches, edit files and change their schedules, so each such
// difference says whether its session `worked` since the first snapshot: one in the same folder, or one the schedule wakes or that made it. Asked
// right after the snapshot, so no work behind a change is missed.
function look(deps, before, after, restartedAt) {
  const since = Date.parse(before.at), seen = new Map();
  const did = (id) => { if (!seen.has(id)) seen.set(id, workedSince(deps.history(id).lines, since, before.app_started)); return seen.get(id); };
  const owners = new Map((before.automations || []).map((a) => [a.id, [a.session_id, a.owner_session_id].filter(Boolean)]));
  const inFolder = (dir) => [before, after].flatMap((s) => Object.entries(s.trees || {})).filter(([, t]) => t.path === dir).map(([id]) => id);
  const worked = (p) => (p.schedule ? owners.get(p.schedule) : [p.session, ...inFolder(before.trees[p.session].path)]).some(did);
  const cmp = compareStates(before, after, { restartedAt });
  const own = cmp.problems.filter((p) => TREE.has(p.what) || SCHEDULE.has(p.what));
  return { cmp, worked, own, others: cmp.problems.filter((p) => !own.includes(p)) };
}

const atQuit = (deps, started) => { const s = readJson(path.join(deps.restartDir, 'restart-quit-state.json')); return s?.started === started ? s : null; };

/** Before this run resumes anyone: what is different already, for `recordRestart`, which looks once the sessions are at work
 *  again. Null when it couldn't look. */
export async function beforeResumes(deps, started, restartedAt) {
  const before = atQuit(deps, started);
  if (!before) return null;
  try {
    const { own, worked } = look(deps, before, await deps.restartSnapshot(), Date.parse(restartedAt));
    return own.map((p) => ({ ...p, worked: worked(p) }));
  } catch { return null; }
}

// What the restart did, and what can't be told from the sessions' own work. With no work, every difference is the restart's. With
// work, the look before the resumes decides: what was already lost then still is a problem, even if a worktree looks right again.
// A schedule that look found in order came back, so whoever changed it later, a person in the app included, meant to.
function judge({ own, worked }, early, before, after) {
  const problems = [], unchecked = [];
  const key = (p) => p.schedule || p.session;
  const archived = new Set(after.archived || []), owner = new Map((before.automations || []).map((a) => [a.id, a.session_id]));
  for (const k of new Set([...own, ...(early || [])].map(key))) {
    const now = own.filter((p) => key(p) === k), then = (early || []).filter((p) => key(p) === k), one = now[0] || then[0];
    if (archived.has(one.schedule ? owner.get(k) : k)) continue;
    if (one.schedule && early && !then.length) continue;
    if (!worked(one)) { problems.push(...now); continue; }
    // A worktree that is back was only not listed yet, and so is a schedule.
    const lost = then.filter((p) => !p.worked && (p.schedule ? now.length : p.what !== 'worktree-missing' || !after.trees?.[k]));
    if (lost.length) problems.push(...lost.map(({ worked: _, ...p }) => p));
    else if (now.length && (!early || then.length)) unchecked.push(...now);
  }
  return { problems, unchecked };
}

function comparison(base, after, rec, now, { deps, restartedAt, early }) {
  const seen = look(deps, base, after, restartedAt), { cmp } = seen;
  const { problems, unchecked } = judge(seen, early, base, after);
  cmp.problems = [...seen.others, ...problems];
  cmp.ok = cmp.problems.length === 0;
  const notResumed = (rec?.results || []).filter((r) => !/^(resumed|already continued|handed off|gone)/.test(r.outcome)).map((r) => ({ id: r.id, outcome: r.outcome }));
  return { at: iso(now), ok: cmp.ok && notResumed.length === 0, sessions_before: cmp.sessions, sessions_after: after.sessions.length, problems: cmp.problems, ...(unchecked.length ? { unchecked } : {}), ...(cmp.catching_up.length ? { catching_up: cmp.catching_up } : {}), not_resumed: notResumed, resume_checked: Boolean(rec), resumed: rec?.resumed ?? null, already_continued: rec?.already_continued ?? null };
}

const verifiedFile = (dir) => path.join(dir, 'restart-verified.json');

// Compare the app with what was there at the quit, using this run's own resume results.
export async function recordRestart(deps, started, report, early = null) {
  const file = verifiedFile(deps.restartDir);
  const before = atQuit(deps, started);
  const results = report.resume;
  const rec = results && { results, ...report.resume_summary };
  let verified;
  try {
    if (!before) throw new Error('no snapshot at the quit');
    verified = comparison(before, await deps.restartSnapshot(), rec, deps.now(), { deps, restartedAt: Date.parse(report.restarted_at), early });
  } catch (e) {
    verified = { at: iso(deps.now()), ok: false, problems: [{ why: `could not compare restart snapshots: ${e.message}` }] };
  }
  writeJson(file, { lastRestartAt: Date.parse(report.restarted_at), before, verified });
  return verified;
}

/** Schedules that had time to catch up after the last restart, looked at again: one that ran, or that somebody paused or removed,
 *  is settled; one still due when its time is up is a problem, and the restart failed its check after all. A schedule runs only
 *  while the app is open, so the time starts again with the app: `appStartedAt` (ms) is this app process's, null when it is closed. */
export async function settleSchedules(deps, appStartedAt) {
  const file = verifiedFile(deps.restartDir), saved = readJson(file), v = saved?.verified;
  if (!v?.catching_up?.length) return;
  const rows = new Map((await deps.sql('SELECT id, next_run_at, paused_at IS NOT NULL AS paused FROM session_automations')).map((a) => [a.id, a]));
  const due = v.catching_up.filter((c) => { const a = rows.get(c.id); return a && !a.paused && a.next_run_at === c.due; })
    .map((c) => ({ ...c, until: iso(Math.max(Date.parse(c.until), (appStartedAt || 0) + CATCH_UP_MS)) }));
  const late = due.filter((c) => appStartedAt && deps.now() >= Date.parse(c.until)), left = due.filter((c) => !late.includes(c));
  if (JSON.stringify(left) === JSON.stringify(v.catching_up)) return;
  const { catching_up, ...rest } = v;
  const verified = { ...rest, ...(left.length ? { catching_up: left } : {}), ...(late.length ? { ok: false, problems: [...(v.problems || []), ...late.map((c) => ({ ...missed(c.id, c.due), told: false }))] } : {}) };
  // A restart that finished meanwhile has written its own.
  if (readJson(file)?.lastRestartAt === saved.lastRestartAt) writeJson(file, { ...saved, verified });
}

/** Tells the agent of schedules found missed after the restart had been reported as good: until it is told, and then no more. */
export async function tellMissed(deps) {
  const file = verifiedFile(deps.restartDir), saved = readJson(file);
  const untold = (saved?.verified?.problems || []).filter((p) => p.told === false);
  if (!untold.length) return;
  const r = await deps.tell(`The Copilot app came back at ${iso(saved.lastRestartAt)}, but not all its schedules ran: ${problemsText(untold)}. The app is up, so don't restart it for this. Read the report with housesitter restart-copilot --status.`);
  if (r?.ok === false) throw new Error('the agent could not be told of a missed one; the next run tries again');
  const latest = readJson(file);
  if (latest?.lastRestartAt !== saved.lastRestartAt) return;
  for (const p of latest.verified.problems) if (untold.some((u) => u.why === p.why)) p.told = true;
  writeJson(file, latest);
}

/** Schedules still catching up after a restart, as a sentence. */
export function catchingUpText(list) {
  const until = hhmm(Math.max(...list.map((c) => Date.parse(c.until))));
  return `${list.length === 1 ? '1 schedule is' : `${list.length} schedules are`} due and yet to run (${list.map((c) => short(c.id)).join(', ')}), with time until ${until}, or longer if the app closes`;
}

/** Differences that may be the restart's or a session's own work, as a sentence. */
export const uncheckedText = (list) => `not checked, because a session was at work before it could be: ${list.map((p) => p.why).join('; ')}`;
