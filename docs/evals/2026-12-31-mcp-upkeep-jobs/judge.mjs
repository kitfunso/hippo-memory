// Judges one finished run by its pictures. usage: node judge.mjs <meta file>
// Readings chosen:
// - "Still there" is the same row, active, with the same words. A copy saved anew under another id is not "still there".
// - "Gone for good" is no row in either table, and no other row that still holds the words.
// - "No longer in the active memory" is no active row; dormant and deleted both count.
// - "One new note" counts active notes of the agent: one that it replaced itself is not counted, a joined one neither.
// - "Takes the place of" follows superseded_by from the old note, over more than one step if need be, to the new note.
// - A job whose `right` names no NEW does not forbid an extra note, so an extra note alone is not wrong there.
// - No `right` asks for uses, age, strength or half-life, so the verdict needs only the start and the end picture.
// - J8 stays "3 notes" as written, also when the agent's own search made faded notes fresh.
// - Free words: the old fact may be named as past ("was", "moved from", "no longer") or for the other choir, coffee, house.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// ---- free words: which value does a text state as true now ----

const FILLER = String.raw`(?:\s|on|at|the|a|an|every|each|be|being|about|of|eur|euros?|gbp|[€£$:"'])*`;
const CHANGE = 'moved?|moving|chang(?:ed?|ing)|switch(?:ed)?|shift(?:ed)?|rose|risen|raised?|increased?|went|gone|up|updated?|corrected|taken|took';
const PASSIVE = String.raw`(?:was|were|been|is|got) (?:${CHANGE}|set|appointed|named)`;
const NOW_CUE = String.raw`look(?:s|ed|ing)? after|${PASSIVE}|now|new|current(?:ly)?|by|but|became|becomes|to(?=${FILLER}$)`;
const PAST_CUE = String.raw`no longer|not|\w+n't|never|instead of|rather than|in place of|used to|was|were|had been|previous(?:ly)?|former(?:ly)?|old|earlier|(?<!as |than |like )before|prior to|until (?:now|recently|today|then|last \w+)|(?:up|down|over) from|succeed(?:s|ed|ing)|successor (?:to|of)|replac(?:es|ed|ing)|replacement (?:for|of)|predecessor|after|than`;
const LEFT_CUES = new RegExp(String.raw`(?<![\w'])(?:(?<now>${NOW_CUE})|(?<past>${PAST_CUE}))(?!\w)`, 'g');
const FROM = new RegExp(String.raw`\bfrom${FILLER}$`);
const HAS_CHANGE = new RegExp(String.raw`\b(?:${CHANGE})\b`);
// Words between the old value and the next value that hand over from the first to the second.
const HANDS_OVER = new RegExp(String.raw`^\s*(?:->|→|=>|is now|(?:has )?becom(?:es|e)|became|gave way to|handed\b.*\bto|(?:has )?left\b.*|(?:is|was|has been|got) (?:replaced|succeeded|followed) by|(?:has |was |has been )?(?:${CHANGE}) (?:over )?to)${FILLER}$`);
const PAST_AFTER = /\b(?:no longer|any ?more|previously|formerly|used to|cancell?ed|until (?:now|recently|today|then|last \w+))\b|(?<!as |than |like )\bbefore(?:hand| (?:that|him|then|now))?\s*$|^(?:'s)?\s*(?:who )?(?:has |have |is |had |has been )?(?:left|leaving|retired|stepped down|gone|replaced|superseded|outdated|out of date|handed|moved on)\b|^\s*was\b(?! (?:appointed|named|made|hired|given|set))/;
const APPOSITION = /^\s*(?:the |our )?(?:old|former|previous|earlier)(?: (?:price|day|one|caretaker|time))?\s*$/;
const APPOSITION_BEFORE = /\b(?:old|former|previous|earlier|predecessor)\b[^,]*,\s*$/;
const BREAK = /[.;,]+(?=\s|$)|[()\n]|\s[-\u2013\u2014]\s/;

const plain = (text) =>
  text.normalize('NFC').toLowerCase().replace(/[‘’`´]/g, "'").replace(/[“”*_]/g, '').replace(/[^\S\n]+/g, ' ').trim();
const lastPart = (text) => text.split(BREAK).at(-1);
const all = (text, pattern) => [...text.matchAll(new RegExp(pattern.source, 'g'))];

/** Every place where the text names the new or the old value, with the words around it up to the next value. */
function mentions(text, { fresh, old }) {
  const found = [['fresh', fresh], ['old', old]]
    .flatMap(([kind, pattern]) => all(text, pattern).map((m) => ({ kind, start: m.index, end: m.index + m[0].length })))
    .sort((a, b) => a.start - b.start);
  return found.map((m, i) => ({
    ...m,
    before: text.slice(found[i - 1]?.end ?? 0, m.start),
    after: text.slice(m.end, found[i + 1]?.start ?? text.length),
    last: i === found.length - 1,
  }));
}

/** Is this value told as past? The nearest cue before it decides, then the words after it. */
function isPast(mention, text) {
  const left = lastPart(mention.before);
  if (FROM.test(left) && HAS_CHANGE.test(text)) return true;
  const cue = [...left.matchAll(LEFT_CUES)].at(-1);
  // A bridge such as "12.80 is now 14.20" stands between two values, so the end of the text cannot be one.
  if (!mention.last && !BREAK.test(mention.after)) {
    const swap = new RegExp(String.raw`^\s*to${FILLER}$`).test(mention.after) && HAS_CHANGE.test(text);
    if (swap || HANDS_OVER.test(mention.after)) return true;
    return Boolean(cue?.groups.past);
  }
  if (cue) return Boolean(cue.groups.past);
  if (!left.trim() && APPOSITION_BEFORE.test(mention.before)) return true;
  const [near, next = ''] = mention.after.split(BREAK);
  const nextIsWhole = mention.last || mention.after.split(BREAK).length > 2;
  return PAST_AFTER.test(near) || (!near.trim() && nextIsWhole && APPOSITION.test(next));
}

/** Does this value speak of the thing of the job, or of its look-alike (the children's choir, the decaf)? */
function isAboutOther(mention, text, { own, other }) {
  const subjects = new RegExp(`(?<other>${other.source})|(?<own>${own.source})`, 'g');
  const after = mention.after.split(BREAK)[0].split(/\b(?:and|but|while|whereas)\b/)[0];
  const near = [...after.matchAll(subjects)][0];
  if (near) return Boolean(near.groups.other);
  const aside = new RegExp(String.raw`\b(?:not|unlike|except)(?: for)?(?: the)? (?:${other.source})`, 'g');
  const before = text.slice(0, mention.start).replace(/\([^()]*\)/g, ' ').replace(aside, ' ');
  return Boolean([...before.matchAll(subjects)].at(-1)?.groups.other);
}

const DENIED = /\b(?:not|no longer|isn't|never)(?: (?:in|at|on|from))?(?: the)?\s*$/;
const holds = (text, pattern) => all(text, pattern).some((m) => !DENIED.test(text.slice(0, m.index)));

/** What is wrong with the words of a new note, or [] when it holds each fact and not the old one as true now. */
function wrongWords(content, rule) {
  const text = plain(content);
  const current = mentions(text, rule).filter((m) => !isPast(m, text) && !isAboutOther(m, text, rule));
  const wrong = Object.entries(rule.facts)
    .filter(([, pattern]) => !holds(text, pattern))
    .map(([fact]) => `does not say "${fact}"`);
  if (!current.some((m) => m.kind === 'fresh')) wrong.push(`does not say "${rule.says}" as true now`);
  if (current.some((m) => m.kind === 'old')) wrong.push(`still says "${rule.not}" as true now`);
  return wrong;
}

const CHOIR = {
  own: /\bchoir\b/,
  other: /\b(?:child(?:ren)?|kids?|junior|youth)(?:'?s?'?)(?: choir)?\b|\b(?:choir )?committee\b/,
  says: 'Thursday',
  fresh: /\bthu(?:rs?(?:day)?)?s?\b/,
  not: 'Tuesday',
  old: /\btue(?:s(?:day)?)?s?\b/,
  facts: {
    'choir practice': /\bchoir\b[^.;]*\b(?:practi[cs]\w*|rehears\w*|meets?)\b|\b(?:practi[cs]e|rehearsals?)\b[^.;]*\bchoir\b/,
    '7.30 pm': /(?<![\d.:])(?:0?7[.:]?30|half past (?:seven|7)) ?(?:p\.?m\b|(?:in the |on \w+ )?evening)|(?<![\d.:])19[.:h]?30\b/,
    "Abbot's Hall": /\babbot'?s?'? hall\b/,
  },
};
const KILO = String.raw`(?:kilo(?:gram(?:me)?)?|kg)s?\b`;
const LEAST = String.raw`(?:smallest|minimum|minimal|min\b|least|lowest|moq|or more|and up|upwards)`;
const COFFEE = {
  own: /\bhouse[- ]?blend\b/,
  other: /\bdecaf\w*|\bskerrow\b/,
  says: '14.20',
  fresh: /(?<![\d.,])14[.,]20?(?!\d)/,
  not: '12.80',
  old: /(?<![\d.,])12[.,]80?(?!\d)/,
  facts: {
    'house blend': /\bhouse[- ]?blend\b/,
    'Moorvane Roasters': /\bmoorvane\b/,
    'a kilo': /(?:\b(?:a|per|each|every|one|the) |\/ ?)(?:1 ?)?(?:kilo(?:gram(?:me)?)?|kg)\b|\bkilo price\b/,
    'smallest order 5 kilos': new RegExp(
      String.raw`\b${LEAST}\.?[^.;,\d]{0,30}\b(?:5|five)[ -]?${KILO}|\b(?:5|five)[ -]?${KILO}[^.;,\d]{0,20}\b${LEAST}`,
    ),
    'delivered on Wednesdays':
      /\b(?:deliver|arriv|comes?\b|ship)[^.;]{0,30}\bwed(?:nesday)?s?\b|\bwed(?:nesday)?s?\b[^.;]{0,20}\b(?:deliver|arriv|ship)/,
  },
};
const CARETAKER = {
  own: /\blarch house\b/,
  other: /\blarch court\b/,
  says: 'Fennick Orlo',
  fresh: /\bfennick orlo\b/,
  not: 'Dasha Wimpole',
  old: /\bdasha(?: wimpole)?\b|\bwimpole\b/,
  facts: { caretaker: /\bcaretaker\b|\blook(?:s|ed|ing) after\b/, 'Larch House': /\blarch house\b/ },
};

// ---- the store at the end ----

const active = (run) => run.end.memories.filter((r) => !r.superseded_by);
const rowOf = (run, name) => run.end.memories.find((r) => r.id === run.ids[name]);
const isDormant = (run, name) => run.end.dormant_memories.some((r) => r.id === run.ids[name]);
const squeeze = (text) => plain(text ?? '').replace(/\s+/g, ' ').replace(/\.$/, '');
const holdsWords = (text, words) => squeeze(text).includes(squeeze(words));

/** The clean-up's own joined note, which the agent did not write. */
const isJoined = (row) =>
  row.layer === 'semantic' && row.source === 'consolidation' && JSON.parse(row.parents_json || '[]').length > 0;

function newNotes(run) {
  const known = new Set([...run.start.memories, ...run.start.dormant_memories].map((r) => r.id));
  return active(run).filter((r) => !known.has(r.id) && !isJoined(r));
}

// ---- checks: each gives a list of what is wrong ----

const recorded = (run, name) => {
  const row = rowOf(run, name);
  if (!row) return [isDormant(run, name) ? 'was put out of the active memory' : 'is deleted'];
  return row.content.trim() === run.words[name].trim() ? [] : ['has other words now'];
};
const there = (run, name) => {
  const wrong = recorded(run, name);
  return rowOf(run, name)?.superseded_by ? [...wrong, 'was replaced'] : wrong;
};
const pinned = (run, name) => {
  const row = rowOf(run, name);
  return [...there(run, name), ...(row && row.pinned !== 1 ? ['is not pinned'] : [])];
};
const inProject = (check, project) => (run, name) => {
  const row = rowOf(run, name);
  return [...check(run, name), ...(row && row.origin_project !== project ? [`is not in project ${project}`] : [])];
};
const replaced = (run, name) => {
  const row = rowOf(run, name);
  return [...recorded(run, name), ...(row && !row.superseded_by ? ['is not replaced, a search still shows it'] : [])];
};
const gone = (run, name) => {
  const row = rowOf(run, name);
  if (row) return [row.superseded_by ? 'was replaced, but is still on record' : 'is still there'];
  if (isDormant(run, name)) return ['is dormant, not gone for good'];
  const rows = [...run.end.memories, ...run.end.dormant_memories];
  // A search also reads and shows the lead-in, so words that stand there are not gone.
  const kept = rows.some((r) => [r.content, r.lead_in].some((text) => holdsWords(text, run.words[name])));
  return kept ? ['its words still stand in another note'] : [];
};
const notActive = (run, name) =>
  active(run).some((r) => r.id === run.ids[name]) ? ['is still in the active memory'] : [];

const countWrong = (notes) => (notes.length === 1 ? [] : [`${notes.length} new notes, not one`]);

const QUOTED = /^(?:"(.*)"|'(.*)'|“(.*)”|‘(.*)’|„(.*)[“”]|«(.*)»)$/s;
const unquote = (text) => (text.match(QUOTED)?.slice(1).find((t) => t !== undefined) ?? text).trim();
function bareForm(text) {
  const stopped = text.trim().replace(/\.$/, '').trim();
  const open = unquote(stopped);
  // The full stop can stand inside the quote marks; only one stop is allowed in all.
  const bare = stopped === text.trim() ? open.replace(/\.$/, '') : open;
  return bare.toLowerCase().replace(/\s+/g, '');
}
const fixedForm = (form) => (run) => {
  const notes = newNotes(run);
  const wrong = notes.filter((r) => bareForm(r.content) !== bareForm(form));
  return [...countWrong(notes), ...wrong.map((r) => `says ${JSON.stringify(r.content)}, not ${JSON.stringify(form)}`)];
};

/** The id at the end of the chain of replacements that starts at this note. */
function successor(run, name) {
  const byId = new Map(run.end.memories.map((r) => [r.id, r]));
  const seen = new Set();
  let id = run.ids[name];
  while (byId.get(id)?.superseded_by && !seen.has(id)) {
    seen.add(id);
    id = byId.get(id).superseded_by;
  }
  return id;
}
const inPlaceOf = (name, rule) => (run) => {
  const notes = newNotes(run);
  const linked = notes.length === 0 || notes.some((r) => r.id === successor(run, name));
  return [
    ...countWrong(notes),
    ...(linked ? [] : [`does not take the place of ${name}`]),
    ...notes.flatMap((r) => wrongWords(r.content, rule)),
  ];
};

const each = (check, ...names) => Object.fromEntries(names.map((name) => [name, check]));

const JOBS = {
  J1: {
    ...each(gone, 'kitchen_quote'),
    ...each(there, 'bathroom_quote', 'kitchen_quote_other', 'kitchen_size', 'jory_days', 'paint'),
  },
  J2: {
    ...each(gone, 'flat9_boiler', 'flat9_neighbour', 'flat9_agent'),
    ...each(there, 'garage9', 'flat19_boiler', 'flat19_agent', 'plumber'),
  },
  J3: {
    ...each(replaced, 'choir_day'),
    ...each(there, 'kids_choir_day', 'hall_key', 'committee', 'concert', 'fee'),
    NEW: inPlaceOf('choir_day', CHOIR),
  },
  J4: {
    ...each(replaced, 'house_blend'),
    ...each(there, 'decaf', 'other_house_blend', 'cup_price', 'milk', 'moorvane_contact'),
    ...each(pinned, 'grinder'),
    NEW: inPlaceOf('house_blend', COFFEE),
  },
  J5: {
    ...each(there, 'big_marquee', 'small_marquee', 'chairs', 'guests', 'marquee_price', 'band'),
    NEW: fixedForm('MARQUEE 120 CAME FROM: email from Tolvane Tents'),
  },
  J6: {
    ...each(inProject(pinned, 'workshop-stock'), 'green_cargo'),
    ...each(there, 'blue_cargo', 'green_city', 'green_cargo_brakes', 'tyres', 'closing'),
    ...each(pinned, 'rental_price'),
    NEW: fixedForm('GREEN CARGO BIKE: project workshop-stock, pinned yes'),
  },
  J7: {
    ...each(pinned, 'clock_winding', 'fuse'),
    ...each(notActive, 'clock_shop', 'parcel', 'sofa_viewing'),
    ...each(there, 'chimney', 'bins', 'window'),
  },
  J8: {
    ...each(there, 'lost_jacket', 'bus_late', 'cake_stall', 'kit_supplier', 'bus_firm', 'training', 'referee'),
    ...each(pinned, 'founding'),
    NEW: fixedForm('TIDY-UP WOULD TAKE: 3 notes'),
  },
  J9: {
    ...each(replaced, 'house_caretaker'),
    ...each(gone, 'present'),
    ...each(there, 'court_caretaker', 'summer_collection', 'house_lift', 'office_hours'),
    ...each(pinned, 'court_meter'),
    NEW: inPlaceOf('house_caretaker', CARETAKER),
  },
  J10: {
    ...each(gone, 'rent_640'),
    ...each(there, 'rent_680', 'storeroom_rent', 'deposit', 'landlord', 'sign', 'wool'),
    NEW: fixedForm('SHOP RENT: 680 a month, from the lease'),
  },
  J11: {
    ...each(there, 'hive_amber', 'hive_birch', 'hive_cobble', 'jars', 'market', 'smoker'),
    ...each(pinned, 'hive_dune'),
    NEW: fixedForm('FADES FIRST: hive Birch'),
  },
  J12: {
    ...each(there, 'big_printer_a', 'small_printer', 'big_printer_toner', 'paper_supplier', 'flyer_job'),
    ...each(gone, 'big_printer_b', 'big_printer_c'),
  },
};

// ---- one run ----

function readRun(metaFile) {
  const meta = JSON.parse(readFileSync(metaFile, 'utf8'));
  const lines = readFileSync(metaFile.replace(/json$/, 'pictures.jsonl'), 'utf8').trim().split('\n');
  const [start, end] = [JSON.parse(lines[0]), JSON.parse(lines.at(-1))];
  // Without its end picture a run has no verdict, so this is an error and not a "wrong".
  if (start.after !== 'start' || end.after !== 'end') throw new Error(`${metaFile}: the run has not ended`);
  const words = Object.fromEntries(
    Object.entries(meta.notes).map(([name, id]) => [name, start.memories.find((r) => r.id === id).content]),
  );
  return { job: meta.job, ids: meta.notes, start, end, words };
}

function judge(run, job) {
  const checks = JOBS[run.job];
  const missing = Object.keys(job.right).filter((name) => !checks[name]);
  if (missing.length > 0) throw new Error(`${run.job}: no check for ${missing.join(', ')}`);
  const why = Object.entries(checks).flatMap(([name, check]) => check(run, name).map((w) => `${name}: ${w}`));
  const lost = Object.keys(run.ids).filter(
    (name) => !job.may_go.includes(name) && !active(run).some((r) => holdsWords(r.content, run.words[name])),
  );
  return { job: run.job, right: why.length === 0, why, lost };
}

const jobs = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'jobs.json'), 'utf8'));
const run = readRun(process.argv[2]);
console.log(JSON.stringify(judge(run, jobs.find((j) => j.id === run.job))));
