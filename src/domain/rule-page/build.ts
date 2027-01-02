// The order of the model calls of a build. `hippo rules build` reads the parts 3 at a time, joins,
// then checks each note; a run asks one question. Pure: the caller gives the models, save and time.
import { describeLlmFailure, type Llm } from '../../base/ports/llm.js';
import { redactSecretsWide } from '../../base/util/secret-detect.js';
import { DATE_PREFIX_CHARS } from '../../base/util/token-text.js';
import type { UntypedKind } from '../../base/util/typed-words.js';
import { applyChanges, changePrompt, changesOf } from './change.js';
import {
  CHECK_NOTES,
  checkPrompt,
  checkStart,
  joinPrompt,
  parseCheck,
  parseLines,
  parseNotes,
  partsOf,
  readPrompt,
} from './page.js';
import type { Line, Lose, Message, Note, RulePage } from './page.js';

// The Claude Code adapter pins the model and the answer length by its flags, so this only fills the port.
const MAX_TOKENS = 8_000;
const AT_ONCE = 3;
const TRIES = 3;
// shortcut: the first build reads only the newest parts, raise it when users ask for older rules.
const FIRST_PARTS = 30;
const NOTES_KEPT = 1_000;
const PART_TOKENS = { in: 20_000, out: 6_000 };
const JOIN_TOKENS = { inPerNote: 80, notesPerPart: 21, out: 13_000 };
const CHECK_TOKENS = { inPerNote: 95, outPerNote: 85 };
const STOPPED = 'you stopped the build';
const CALL_MESSAGES = 20;

/** What one question of a run read, for the caller to save in the same write as the lines. */
export interface Answered {
  /** Times of the messages that now count as read. */
  readonly read: readonly string[];
  /** The same answer on a newer page; null when a line that it names has other words now. */
  readonly again: (page: RulePage | null) => RulePage | null;
}

export interface BuildInput {
  /** null: no page file yet. */
  readonly page: RulePage | null;
  /** The messages after the read mark of this build. */
  readonly messages: readonly Message[];
  readonly read: Llm;
  readonly join: Llm;
  /** A run gives `answered`, and returns the page it wrote, or null when it wrote none. */
  readonly save: (
    page: RulePage,
    answered?: Answered,
  ) => RulePage | null | void | Promise<RulePage | null | void>;
  readonly say: (line: string) => void;
  readonly now: string;
  readonly signal?: AbortSignal | undefined;
  /** Who pays, said after the size. */
  readonly payer?: string;
  /** Stops after the size: no call and no save. */
  readonly dryRun?: boolean;
}

/** A run: one call that changes the page, in place of read, join and check. */
export type RunInput = Omit<BuildInput, 'read' | 'join' | 'payer' | 'dryRun'> & {
  readonly change: Llm;
};

/** `page` is the page as it was last saved. */
export type BuildResult =
  | { readonly kind: 'done'; readonly page: RulePage }
  | { readonly kind: 'stopped'; readonly page: RulePage; readonly cause: string };

type Answer<T> =
  | { readonly kind: 'ok'; readonly value: T }
  | { readonly kind: 'skipped'; readonly refused: boolean }
  | { readonly kind: 'stop'; readonly cause: string };

const EMPTY: RulePage = { version: 1, readTo: null, nextId: 1, notes: [], page: null, dropped: [] };

/** By kind only: the words are the thing that must not be shown. */
function sayLost(say: BuildInput['say'], lost: readonly ReadonlySet<UntypedKind>[]): void {
  if (lost.length === 0) return;
  const kinds = [...new Set(lost.flatMap((set) => [...set]))].join(', ');
  say(`Left out, because you never typed some of its words: ${lost.length} (${kinds}).`);
}

/** The one function that calls a model, so no prompt leaves without the mask. */
async function ask<T>(
  input: BuildInput | RunInput,
  llm: Llm,
  prompt: string,
  parse: (text: string, lose: Lose) => T | undefined,
  tries = TRIES,
): Promise<Answer<T>> {
  const { signal, say } = input;
  let refused = true;
  for (let attempt = 0; attempt < tries; attempt++) {
    if (signal?.aborted) return { kind: 'stop', cause: STOPPED };
    if (attempt > 0) say(`A call got no usable answer. Try ${attempt + 1} of ${tries}.`);
    const reply = await llm.send({
      prompt: redactSecretsWide(prompt),
      maxTokens: MAX_TOKENS,
      signal,
    });
    if (reply.ok) {
      const lost: ReadonlySet<UntypedKind>[] = [];
      const value = parse(reply.text, (kinds) => lost.push(kinds));
      if (value !== undefined) {
        sayLost(say, lost);
        return { kind: 'ok', value };
      }
      refused = false;
    } else if (signal?.aborted) {
      return { kind: 'stop', cause: STOPPED };
    } else if (reply.failure.kind === 'unreadable' && !('change' in input)) {
      // For a run, no answer in time is a stop and no fault of the message.
      refused = false;
    } else if (reply.failure.kind !== 'empty') {
      return { kind: 'stop', cause: describeLlmFailure(reply.failure) };
    }
  }
  return { kind: 'skipped', refused };
}

/** The notes read last, and each note that a line cites. */
function trimmed(notes: readonly Note[], lines: readonly Line[]): readonly Note[] {
  // By order of reading, not by date: a note from an old message must still reach a join.
  const last = notes.slice(-NOTES_KEPT).map((n) => n.id);
  const kept = new Set([...last, ...lines.flatMap((l) => l.from)]);
  return notes.filter((n) => kept.has(n.id));
}

function partsToRead(input: BuildInput, page: RulePage): Message[][] {
  const parts = partsOf(input.messages);
  if (page.readTo || parts.length <= FIRST_PARTS) return parts;
  const newest = parts.slice(-FIRST_PARTS);
  const from = newest[0][0].at.slice(0, DATE_PREFIX_CHARS);
  input.say(`Only the newest ${FIRST_PARTS} parts are read: your messages from ${from} on.`);
  return newest;
}

function saySize(input: BuildInput, page: RulePage, parts: number): void {
  const notes = page.notes.length + JOIN_TOKENS.notesPerPart * parts;
  const open = page.page?.joinedTo !== page.readTo || page.page === null;
  const joins = parts > 0 || (open && notes > 0) ? 1 : 0;
  if (parts + joins === 0) return;
  const checks = joins * Math.ceil(notes / CHECK_NOTES);
  const perNote = JOIN_TOKENS.inPerNote + CHECK_TOKENS.inPerNote;
  const tokensIn = parts * PART_TOKENS.in + joins * notes * perNote;
  const tokensOut =
    parts * PART_TOKENS.out + joins * (JOIN_TOKENS.out + notes * CHECK_TOKENS.outPerNote);
  const count = (n: number): string => (Math.ceil(n / 1_000) * 1_000).toLocaleString('en-US');
  input.say(
    `About ${parts + joins + checks} calls to your own Claude Code: ` +
      `about ${count(tokensIn)} tokens in and ${count(tokensOut)} out.`,
  );
  if (input.payer !== undefined) input.say(input.payer);
}

async function readParts(
  input: BuildInput,
  start: RulePage,
  parts: Message[][],
): Promise<BuildResult> {
  let page = start;
  for (let i = 0; i < parts.length; i += AT_ONCE) {
    const batch = parts.slice(i, i + AT_ONCE);
    const answers = await Promise.all(
      batch.map((part) =>
        ask(input, input.read, readPrompt(part), (t, lose) => parseNotes(t, part, 0, lose)),
      ),
    );
    const stop = answers.find((a) => a.kind === 'stop');
    // A fault that hits every part must not end in an empty page.
    if (
      !answers.some((a) => a.kind === 'ok') &&
      !answers.every((a) => a.kind === 'skipped' && a.refused)
    ) {
      return {
        kind: 'stopped',
        page,
        cause: stop?.cause ?? 'no part of the batch got a usable answer',
      };
    }
    const done = stop === undefined ? answers.length : answers.indexOf(stop);
    if (done > 0) {
      page = addParts(input, page, batch.slice(0, done), answers);
      await input.save(page);
      input.say(`Read ${i + done} of ${parts.length} parts, ${page.notes.length} notes.`);
    }
    if (stop !== undefined) return { kind: 'stopped', page, cause: stop.cause };
  }
  return { kind: 'done', page };
}

/** The page with the finished parts of one batch, in order. */
function addParts(
  input: BuildInput,
  page: RulePage,
  finished: readonly Message[][],
  answers: readonly Answer<Note[]>[],
): RulePage {
  let { nextId, readTo } = page;
  const notes = [...page.notes];
  finished.forEach((part, i) => {
    const answer = answers[i];
    const last = part[part.length - 1].at;
    readTo = last;
    if (answer.kind === 'ok') {
      notes.push(...answer.value.map((note) => ({ ...note, id: nextId++ })));
    } else {
      const [from, to] = [part[0].at, last].map((at) => at.slice(0, DATE_PREFIX_CHARS));
      input.say(
        `Skipped the messages from ${from} to ${to}: no usable answer. Later builds do not read them.`,
      );
    }
  });
  return { ...page, nextId, readTo, notes: trimmed(notes, page.page?.lines ?? []) };
}

/** The lines after every note got an answer. What stays open after the last call is said, not hidden. */
async function checkNotes(
  input: BuildInput,
  { notes, dropped }: RulePage,
  lines: readonly Line[],
): Promise<Extract<Answer<readonly Line[]>, { kind: 'ok' | 'stop' }>> {
  input.say('Checking each note against the page.');
  let check = checkStart(notes, lines);
  const calls = Math.ceil(notes.length / CHECK_NOTES) + TRIES - 1;
  for (let i = 0; i < calls && check.open.length > 0; i++) {
    const now = check;
    const parse = (text: string, lose: Lose) => parseCheck(text, notes, now, dropped, lose);
    const answer = await ask(input, input.join, checkPrompt(notes, now, dropped), parse, 1);
    if (answer.kind === 'stop') return answer;
    if (answer.kind === 'ok') check = answer.value;
  }
  if (check.open.length > 0) {
    input.say(`Notes with no answer: ${check.open.length}. The page can miss what they ask.`);
  }
  if (check.refused > 0) {
    input.say(
      `Notes left out, because their line may not print or you took it off: ${check.refused}.`,
    );
  }
  return { kind: 'ok', value: check.lines };
}

async function joinNotes(input: BuildInput, page: RulePage): Promise<BuildResult> {
  let lines: readonly Line[] = [];
  if (page.notes.length > 0) {
    input.say('Joining the notes.');
    const parse = (text: string, lose: Lose) => parseLines(text, page.notes, page.dropped, lose);
    const answer = await ask(input, input.join, joinPrompt(page.notes, page.dropped), parse);
    if (answer.kind !== 'ok') {
      const cause = answer.kind === 'stop' ? answer.cause : 'the join got no usable answer';
      return { kind: 'stopped', page, cause };
    }
    const checked = await checkNotes(input, page, answer.value);
    if (checked.kind === 'stop') return { kind: 'stopped', page, cause: checked.cause };
    lines = checked.value;
  }
  const made = { builtAt: input.now, joinedTo: page.readTo, lines };
  return endBuild(input, page, { ...page, page: made });
}

const kept = (page: RulePage): RulePage => ({
  ...page,
  notes: trimmed(page.notes, page.page?.lines ?? []),
});

/** The one end of the typed build and of a run: the page with its new lines, saved. */
async function endBuild(
  input: BuildInput | RunInput,
  before: RulePage,
  page: RulePage,
  answered?: Answered,
): Promise<BuildResult> {
  const next = kept(page);
  const saved = await input.save(next, answered);
  if (saved === null) return { kind: 'stopped', page: before, cause: 'the page was not saved' };
  return { kind: 'done', page: saved ?? next };
}

/** One question about `messages`. An answer that cannot be read sends them again one by one. */
async function changeCall(
  input: RunInput,
  page: RulePage,
  messages: readonly Message[],
): Promise<BuildResult> {
  const shown = { lines: page.page?.lines ?? [], messages };
  const alone = messages.length === 1;
  const answer = await ask(
    input,
    input.change,
    changePrompt(shown.lines, messages),
    (text, lose) => changesOf(text, shown, lose),
    alone ? TRIES : 1,
  );
  if (answer.kind === 'stop') return { kind: 'stopped', page, cause: answer.cause };
  if (answer.kind === 'skipped') {
    if (!alone) {
      return changeCalls(
        input,
        page,
        messages.map((m) => [m]),
      );
    }
    const from = messages[0].at.slice(0, DATE_PREFIX_CHARS);
    input.say(`Gave up on a message from ${from}: no usable answer in ${TRIES} calls.`);
  }
  const changes = answer.kind === 'ok' ? answer.value.changes : [];
  const again = (fresh: RulePage | null): RulePage | null => {
    const next = applyChanges(fresh ?? EMPTY, changes, input.now);
    return next && kept(next);
  };
  const read = messages.map((m) => m.at);
  return endBuild(input, page, again(page) ?? page, { read, again });
}

/** One call after the other, each on the page of the one before; a stop ends them. */
async function changeCalls(
  input: RunInput,
  start: RulePage,
  calls: readonly (readonly Message[])[],
): Promise<BuildResult> {
  let page = start;
  for (const messages of calls) {
    const result = await changeCall(input, page, messages);
    if (result.kind === 'stopped') return result;
    page = result.page;
  }
  return { kind: 'done', page };
}

/** The messages of a run, oldest first and masked, at most 20 in a call. */
const callsOf = (messages: readonly Message[]): Message[][] =>
  partsOf(messages).flatMap((part) =>
    Array.from({ length: Math.ceil(part.length / CALL_MESSAGES) }, (_, i) =>
      part.slice(i * CALL_MESSAGES, (i + 1) * CALL_MESSAGES),
    ),
  );

/** Reads the new messages into notes and joins all notes into the page. A stop keeps each finished
 * part and the page of the last full build. A run changes the page and leaves `readTo`. */
export async function buildRulePage(input: BuildInput | RunInput): Promise<BuildResult> {
  const page = input.page ?? EMPTY;
  if ('change' in input) return changeCalls(input, page, callsOf(input.messages));
  const parts = partsToRead(input, page);
  if (parts.length === 0 && page.page !== null && page.page.joinedTo === page.readTo) {
    input.say('Nothing new to read.');
    if (input.dryRun) return { kind: 'done', page };
    const same = { ...page, page: { ...page.page, builtAt: input.now } };
    await input.save(same);
    return { kind: 'done', page: same };
  }
  saySize(input, page, parts.length);
  if (input.dryRun) return { kind: 'done', page };
  const read = await readParts(input, page, parts);
  return read.kind === 'done' ? joinNotes(input, read.page) : read;
}
