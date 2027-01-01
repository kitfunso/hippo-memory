// What the small-model steps of a sleep share: the limits, the mask, one question for each home,
// the asking, and the mark that says which new notes are done.

import type { MemoryEntry } from '../../base/memory/entry.js';
import type { Llm } from '../../base/ports/llm.js';
import type { SmallModelMark } from '../../base/ports/store/consolidation.js';
import type { EntryCursor } from '../../base/ports/store/types.js';
import { wallMs } from '../../base/util/deadline.js';
import { log } from '../../base/util/log.js';
import { redactSecretsWide } from '../../base/util/secret-detect.js';
import { askModel } from '../../domain/llm/ask-model.js';
import type { SleepContext } from '../types.js';
import { newNotesAfter } from './new-note-finds.js';

const MODEL = 'claude-sonnet-5-6';
const MAX_ANSWER_TOKENS = 4096;
const ASK_TIMEOUT_MS = 60_000;
/** A search waits on an embedder that hangs or is still downloading; past this, the rest waits for the next sleep. */
const SEARCH_MS = 60_000;
const MAX_QUESTIONS = 3;
const MAX_CASES = 20;
const MAX_QUESTION_CHARS = 60_000;
const GIVE_UP_AFTER = 3;
const LINE_BREAKS = /\r\n|[\n\r\v\f\u0085\u2028\u2029]/g;

/** A note's text as a question shows it: masked alone, so an open key block takes none of the
 * notes after it, and on one line. */
export const shown = (note: MemoryEntry): string =>
  redactSecretsWide(note.content).replace(LINE_BREAKS, ' ');

interface Question<Case> {
  readonly cases: Case[];
  outcome: 'waiting' | 'answered' | 'failed' | 'refused';
}

/** A new note the step took, with the question its cases are in; null when it needs none. */
interface Queued<Case> {
  readonly note: MemoryEntry;
  readonly question: Question<Case> | null;
}

/** What sets one step's questions apart. */
export interface NoteStep<Case> {
  /** The step's name in its log lines. */
  readonly what: string;
  /** One of its questions, in the line that gives notes up. */
  readonly noun: string;
  readonly casesOf: (note: MemoryEntry) => Promise<readonly Case[]>;
  readonly textOf: (cases: readonly Case[]) => string;
  readonly answered: (cases: readonly Case[], reply: string) => void | Promise<void>;
}

/** Each note's cases go into the open question of its tenant, scope and project; the plan stops
 * before the first note that needs one question too many, or after a minute of searches. */
async function planQuestions<Case>(
  notes: readonly MemoryEntry[],
  { casesOf, textOf }: NoteStep<Case>,
): Promise<{ readonly queued: Queued<Case>[]; readonly questions: Question<Case>[] }> {
  const fits = (cases: readonly Case[]): boolean =>
    cases.length <= MAX_CASES && textOf(cases).length <= MAX_QUESTION_CHARS;
  const queued: Queued<Case>[] = [];
  const questions: Question<Case>[] = [];
  const open = new Map<string, Question<Case>>();
  const until = wallMs() + SEARCH_MS;
  for (const note of notes) {
    if (wallMs() > until) break;
    const cases = await casesOf(note);
    if (cases.length === 0) {
      queued.push({ note, question: null });
      continue;
    }
    const home = JSON.stringify([note.tenantId, note.scope ?? null, note.originProject ?? null]);
    let question = open.get(home);
    if (!question || !fits([...question.cases, ...cases])) {
      if (questions.length === MAX_QUESTIONS) break;
      question = { cases: [], outcome: 'waiting' };
      questions.push(question);
      open.set(home, question);
    }
    question.cases.push(...cases);
    queued.push({ note, question });
  }
  return { queued, questions };
}

async function askQuestions<Case>(
  llm: Llm,
  questions: readonly Question<Case>[],
  { what, textOf, answered }: NoteStep<Case>,
): Promise<void> {
  for (const question of questions) {
    const reply = await askModel(llm, textOf(question.cases), {
      what,
      model: MODEL,
      maxTokens: MAX_ANSWER_TOKENS,
      timeoutMs: ASK_TIMEOUT_MS,
      log: (line, opts) => log.warn(`sleep: ${line}`, opts?.fields),
    });
    question.outcome = reply.ok ? 'answered' : 'failed';
    if (!reply.ok && reply.refused) question.outcome = 'refused';
    if (reply.ok) await answered(question.cases, reply.text);
    else if (reply.stop) break;
  }
}

const isDone = <Case>({ question }: Queued<Case>): boolean =>
  question === null || question.outcome === 'answered';

/** The last note before the first that `done` refuses, else `from`. */
function lastDone<Case>(
  queued: readonly Queued<Case>[],
  done: (item: Queued<Case>) => boolean,
  from: EntryCursor,
): EntryCursor {
  const stop = queued.findIndex((item) => !done(item));
  const last = queued[(stop < 0 ? queued.length : stop) - 1]?.note ?? from;
  return { created: last.created, id: last.id };
}

// A question the provider always refuses must not be asked for ever.
function nextMark<Case>(
  queued: readonly Queued<Case>[],
  from: SmallModelMark,
  noun: string,
): SmallModelMark {
  const at = lastDone(queued, isDone, from);
  const failed = queued.find((item) => !isDone(item))?.question;
  if (failed?.outcome !== 'refused') return { ...at, failures: 0 };
  const moved = at.id !== from.id || at.created !== from.created;
  const failures = moved ? 1 : from.failures + 1;
  if (failures < GIVE_UP_AFTER) return { ...at, failures };
  const past = lastDone(queued, (item) => isDone(item) || item.question === failed, from);
  // Count only up to the mark: a later note of that question stays behind a second failed one.
  const reached = queued.findIndex((item) => item.note.id === past.id) + 1;
  const given = queued.slice(0, reached).filter((item) => item.question === failed).length;
  log.warn(
    `sleep: ${noun} was refused in ${failures} sleeps in a row; new notes given up: ${given}`,
  );
  return { ...past, failures: 0 };
}

/** Asks `step` about the notes saved since `mark`, and returns the mark to keep. */
export async function askAboutNewNotes<Case>(
  ctx: SleepContext,
  llm: Llm,
  mark: SmallModelMark | null,
  step: NoteStep<Case>,
): Promise<SmallModelMark> {
  const { notes, after, skipped } = await newNotesAfter(ctx, mark);
  if (skipped > 0) {
    log.warn(`sleep: ${step.what} skipped ${skipped} new notes of a long backlog`);
  }
  const { queued, questions } = await planQuestions(notes, step);
  await askQuestions(llm, questions, step);
  return nextMark(queued, { ...after, failures: mark?.failures ?? 0 }, step.noun);
}
