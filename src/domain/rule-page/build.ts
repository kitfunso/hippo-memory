// The order of the model calls of `hippo rules build`: read the parts 3 at a time, save after each
// batch, join, check each note, write the checks. Pure: the caller gives models, save and time.
import { describeLlmFailure, type Llm } from '../../base/ports/llm.js';
import { tryParseJsonList } from '../../base/util/json.js';
import { redactSecretsWide } from '../../base/util/secret-detect.js';
import { DATE_PREFIX_CHARS } from '../../base/util/token-text.js';
import {
  CHECK_NOTES,
  checkPrompt,
  checkStart,
  folderMark,
  joinMark,
  joinPrompt,
  parseCheck,
  parseLines,
  parseNotes,
  partsOf,
  readPrompt,
} from './page.js';
import type { Line, Message, Note, RulePage } from './page.js';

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

export interface BuildInput {
  /** null: no page file yet. */
  readonly page: RulePage | null;
  /** The messages after the read mark of this build. */
  readonly messages: readonly Message[];
  /** The read mark this build reads after and moves; `readTo` when absent. */
  readonly mark?: 'readTo' | 'deletedReadTo';
  /** The deleted folders the scan saw, with or without a new message. */
  readonly folders?: readonly string[];
  readonly read: Llm;
  readonly join: Llm;
  readonly save: (page: RulePage) => void | Promise<void>;
  readonly say: (line: string) => void;
  readonly now: string;
  readonly signal?: AbortSignal | undefined;
  /** Who pays, said after the size. */
  readonly payer?: string;
  /** Stops after the size: no call and no save. */
  readonly dryRun?: boolean;
}

/** `page` is the page as it was last saved. */
export type BuildResult =
  | { readonly kind: 'done'; readonly page: RulePage }
  | { readonly kind: 'stopped'; readonly page: RulePage; readonly cause: string };

type Answer<T> =
  | { readonly kind: 'ok'; readonly value: T }
  | { readonly kind: 'skipped'; readonly refused: boolean }
  | { readonly kind: 'stop'; readonly cause: string };

const EMPTY: RulePage = { version: 1, readTo: null, nextId: 1, notes: [], page: null, dropped: [] };

/** The one function that calls a model, so no prompt leaves without the mask. */
async function ask<T>(
  { signal, say }: BuildInput,
  llm: Llm,
  prompt: string,
  parse: (text: string) => T | undefined,
  tries = TRIES,
): Promise<Answer<T>> {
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
      const value = parse(reply.text);
      if (value !== undefined) return { kind: 'ok', value };
      refused = false;
    } else if (signal?.aborted) {
      return { kind: 'stop', cause: STOPPED };
    } else if (reply.failure.kind === 'unreadable') {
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
  if (page[input.mark ?? 'readTo'] || parts.length <= FIRST_PARTS) return parts;
  const newest = parts.slice(-FIRST_PARTS);
  const from = newest[0][0].at.slice(0, DATE_PREFIX_CHARS);
  input.say(`Only the newest ${FIRST_PARTS} parts are read: your messages from ${from} on.`);
  return newest;
}

type CheckSize = typeof import('./checks.js').checkCallSize;

function saySize(input: BuildInput, page: RulePage, parts: number, checkSize: CheckSize): void {
  const notes = page.notes.length + JOIN_TOKENS.notesPerPart * parts;
  const open = page.page?.joinedTo !== joinMark(page) || page.page === null;
  const joins = parts > 0 || (open && notes > 0) ? 1 : 0;
  const writer = checkSize(page, joins > 0, notes);
  const calls = parts + joins + joins * Math.ceil(notes / CHECK_NOTES) + writer.calls;
  if (calls === 0) return;
  const perNote = JOIN_TOKENS.inPerNote + CHECK_TOKENS.inPerNote;
  const tokensIn = parts * PART_TOKENS.in + joins * notes * perNote + writer.tokensIn;
  const tokensOut =
    parts * PART_TOKENS.out +
    joins * (JOIN_TOKENS.out + notes * CHECK_TOKENS.outPerNote) +
    writer.tokensOut;
  const count = (n: number): string => (Math.ceil(n / 1_000) * 1_000).toLocaleString('en-US');
  input.say(
    `About ${calls} ${calls === 1 ? 'call' : 'calls'} to your own Claude Code: ` +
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
      batch.map((part) => ask(input, input.read, readPrompt(part), (t) => parseNotes(t, part, 0))),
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

const later = (mark: string | undefined, readTo: string): string =>
  // `readTo` is empty when nothing was read; the saved mark then stays.
  mark !== undefined && !(Date.parse(mark) <= Date.parse(readTo)) ? mark : readTo;

/** Saved with each batch, so a stopped build goes on where it stopped. */
const folderMarks = (page: RulePage, folders: readonly string[], readTo: string) => ({
  ...page.deletedRead,
  // A folder with no mark and nothing read stays unmarked: an empty mark is no date.
  ...Object.fromEntries(
    folders.map((f) => [f, later(folderMark(page, f), readTo)]).filter(([, to]) => to !== ''),
  ),
});

/** The page with the finished parts of one batch, in order. */
function addParts(
  input: BuildInput,
  page: RulePage,
  finished: readonly Message[][],
  answers: readonly Answer<Note[]>[],
): RulePage {
  const mark = input.mark ?? 'readTo';
  let { nextId } = page;
  let readTo = '';
  const notes = [...page.notes];
  finished.forEach((part, i) => {
    const answer = answers[i];
    readTo = part[part.length - 1].at;
    if (answer.kind === 'ok') {
      notes.push(...answer.value.map((note) => ({ ...note, id: nextId++ })));
    } else {
      const [from, to] = [part[0].at, readTo].map((at) => at.slice(0, DATE_PREFIX_CHARS));
      input.say(
        `Skipped the messages from ${from} to ${to}: no usable answer. Later builds do not read them.`,
      );
    }
  });
  // Old messages of a folder deleted later must not move the mark back.
  return {
    ...page,
    ...(input.folders?.length && { deletedRead: folderMarks(page, input.folders, readTo) }),
    nextId,
    [mark]: later(page[mark] ?? undefined, readTo),
    notes: trimmed(notes, page.page?.lines ?? []),
  };
}

/** A build of deleted folders reads no live message, so the page keeps its date. */
const builtAt = ({ mark, now }: BuildInput, { page }: RulePage): string =>
  (mark === 'deletedReadTo' ? page?.builtAt : undefined) ?? now;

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
    const parse = (text: string) => parseCheck(text, notes, now, dropped);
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
    const parse = (text: string): Line[] | undefined => parseLines(text, page.notes, page.dropped);
    const answer = await ask(input, input.join, joinPrompt(page.notes, page.dropped), parse);
    if (answer.kind !== 'ok') {
      const cause = answer.kind === 'stop' ? answer.cause : 'the join got no usable answer';
      return { kind: 'stopped', page, cause };
    }
    const checked = await checkNotes(input, page, answer.value);
    if (checked.kind === 'stop') return { kind: 'stopped', page, cause: checked.cause };
    lines = checked.value;
  }
  const joined: RulePage = {
    ...page,
    notes: trimmed(page.notes, lines),
    page: { builtAt: builtAt(input, page), joinedTo: joinMark(page), lines },
  };
  return { kind: 'done', page: joined };
}

/** Reads the new messages into notes and joins all notes. The final page is not saved here. */
async function buildLines(input: BuildInput, checkSize: CheckSize): Promise<BuildResult> {
  const page = input.page ?? EMPTY;
  const parts = partsToRead(input, page);
  // With no part to read, no batch saves the folders' marks, so they are set here.
  const marked: RulePage =
    parts.length === 0 && input.folders?.length
      ? { ...page, deletedRead: folderMarks(page, input.folders, '') }
      : page;
  if (parts.length === 0 && page.page !== null && page.page.joinedTo === joinMark(page)) {
    input.say('Nothing new to read.');
    saySize(input, page, 0, checkSize);
    if (input.dryRun) return { kind: 'done', page };
    const builtPage = { ...page.page, builtAt: builtAt(input, page), joinedTo: joinMark(marked) };
    return { kind: 'done', page: { ...marked, page: builtPage } };
  }
  saySize(input, marked, parts.length, checkSize);
  if (input.dryRun) return { kind: 'done', page };
  const read = await readParts(input, marked, parts);
  return read.kind === 'done' ? joinNotes(input, read.page) : read;
}

/** The writer's call, under the same mask and stop signal as every other call of a build. */
const writerCall = (input: BuildInput) => async (prompt: string) => {
  const answer = await ask(input, input.join, prompt, tryParseJsonList, 1);
  return answer.kind === 'ok' ? answer.value : undefined;
};

/** Reads the new messages, joins the page and writes its checks. A stop keeps each finished part
 * and the page of the last full build. */
export async function buildRulePage(input: BuildInput): Promise<BuildResult> {
  // Loaded by a build only, so that `hippo rules` alone starts no slower.
  const { checkCallSize, writeChecks } = await import('./checks.js');
  const built = await buildLines(input, checkCallSize);
  if (built.kind !== 'done' || input.dryRun) return built;
  const { page: before, save, say } = input;
  const page = await writeChecks({ before, page: built.page, send: writerCall(input), save, say });
  return { kind: 'done', page };
}
