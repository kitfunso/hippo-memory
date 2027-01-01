// With `smallModel.sortPairs` on, a model says how each new note stands to an older one: of every note
// as the last step of a sleep, of the typed rules alone at the end of a chat. No note changes; the
// context block reads the pairs of two typed rules.

import type { MemoryEntry } from '../../base/memory/entry.js';
import type { Llm } from '../../base/ports/llm.js';
import {
  PAIR_LABELS,
  type Consolidation,
  type PairLabel,
  type SmallModelMark,
  type SortedPair,
} from '../../base/ports/store/consolidation.js';
import type { EntryCursor } from '../../base/ports/store/types.js';
import { isLiveUserRule } from '../../base/memory/rule-replaces.js';
import { wallMs } from '../../base/util/deadline.js';
import { plural } from '../../base/util/format.js';
import { errorFields, errorMessage, log } from '../../base/util/log.js';
import { redactSecretsWide } from '../../base/util/secret-detect.js';
import { DEFAULT_TENANT_ID } from '../../base/util/tenant.js';
import { askModel } from '../../domain/llm/ask-model.js';
import { readMarks } from '../../domain/llm/marks.js';
import type { SleepContext } from '../types.js';
import { findsFor, newNotesAfter } from './new-note-finds.js';
import { oneSleepPerStore } from './one-sleep.js';
import type { SleepResult } from './sleep.js';

const ALL_NOTES = 'sortPairs';
/** Has a mark of its own, as the newest rule would wait behind a backlog of other notes. */
const TYPED_RULES = 'sortRules';
const MODEL = 'claude-sonnet-5-6';
const MAX_ANSWER_TOKENS = 4096;
const ASK_TIMEOUT_MS = 60_000;
/** A search waits on an embedder that hangs or is still downloading; past this, the rest waits for the next sleep. */
const SEARCH_MS = 60_000;
const MAX_QUESTIONS = 3;
const MAX_PAIRS = 20;
const MAX_QUESTION_CHARS = 60_000;
const FINDS_PER_NOTE = 3;
const GIVE_UP_AFTER = 3;
const LINE_BREAKS = /\r\n|[\n\r\v\f\u0085\u2028\u2029]/g;

const PROMPT = [
  'Below are pairs of notes that software teams wrote down. The pairs have nothing to do with each ' +
    'other. In each pair, note 1 was saved first and note 2 was saved later. Give each pair exactly ' +
    'one label.',
  '',
  'REPLACED - both notes tell how one and the same thing is (who does it, how much, where, when, ' +
    'with what), and such a thing can change over time. Note 2 is the later one, so it tells how it ' +
    'is now, and what note 1 says no longer holds. Note 2 does not have to say that something ' +
    'changed.',
  'BOTH - both notes are true at the same time, and note 2 does not put an end to what note 1 says.',
  'CLASH - both notes are about one and the same thing that cannot have changed between the two ' +
    'notes, such as a past event, its cause or its date, and they cannot both be right: one of the ' +
    'two writers is wrong.',
  'SAME - both notes say the same thing in other words.',
  'UNKNOWN - the notes do not say enough to choose one of the labels above, for example because it ' +
    'is not clear that they are about the same thing, or not clear that a change has really taken ' +
    'place.',
  '',
  '{cases}',
  '',
  'Answer with one line for each pair and nothing else, in this form:',
  '<pair>: <label>',
  '',
].join('\n');

interface Pair {
  readonly older: string;
  readonly newer: string;
  /** The two notes as the question shows them. */
  readonly text: string;
}

interface Question {
  readonly pairs: Pair[];
  outcome: 'waiting' | 'answered' | 'failed' | 'refused';
}

/** A new note the sleep took, with the question its pairs are in; null when it needs none. */
interface Queued {
  readonly note: MemoryEntry;
  readonly question: Question | null;
}

type PairStore = Required<
  Pick<Consolidation, 'smallModelMark' | 'sortedPairs' | 'noteSortedPairs'>
>;

function pairStoreOf(consolidation: Consolidation): PairStore | null {
  const { smallModelMark, sortedPairs, noteSortedPairs } = consolidation;
  if (!smallModelMark || !sortedPairs || !noteSortedPairs) return null;
  return {
    smallModelMark: smallModelMark.bind(consolidation),
    sortedPairs: sortedPairs.bind(consolidation),
    noteSortedPairs: noteSortedPairs.bind(consolidation),
  };
}

// Each note is masked alone, so an open key block takes none of the notes after it.
const shown = (note: MemoryEntry): string =>
  redactSecretsWide(note.content).replace(LINE_BREAKS, ' ');

const backdated = (note: MemoryEntry): boolean =>
  Date.parse(note.validFrom) < Date.parse(note.created);

// Note 1 is the one saved first, unless both say when they began to hold.
function pairOf(find: MemoryEntry, note: MemoryEntry): Pair {
  const swap =
    backdated(find) && backdated(note) && Date.parse(note.validFrom) < Date.parse(find.validFrom);
  const [older, newer] = swap ? [note, find] : [find, note];
  return {
    older: older.id,
    newer: newer.id,
    text: `Note 1: ${shown(older)}\nNote 2: ${shown(newer)}`,
  };
}

const pairKey = ({ older, newer }: Pick<SortedPair, 'older' | 'newer'>): string =>
  older < newer ? `${older} ${newer}` : `${newer} ${older}`;

function questionText(pairs: readonly Pair[]): string {
  const cases = pairs.map((pair, i) => `Pair ${i + 1}\n${pair.text}`).join('\n\n');
  // A replacer function, so that a `$` in a note stays as written.
  return PROMPT.replace('{cases}', () => cases);
}

const fits = (question: Question, more: readonly Pair[]): boolean =>
  question.pairs.length + more.length <= MAX_PAIRS &&
  questionText([...question.pairs, ...more]).length <= MAX_QUESTION_CHARS;

async function askedPairs(store: PairStore): Promise<ReadonlySet<string>> {
  const asked = new Set<string>();
  let after: string | undefined;
  do {
    const page = await store.sortedPairs({ limit: 1000, after });
    for (const pair of page.pairs) asked.add(pairKey(pair));
    after = page.next ?? undefined;
  } while (after);
  return asked;
}

/** Each note's pairs go into the open question of its tenant, scope and project; the plan stops
 * before the first note that needs one question too many, or after a minute of searches. */
async function planQuestions(
  ctx: SleepContext,
  notes: readonly MemoryEntry[],
  asked: ReadonlySet<string>,
  takes: (note: MemoryEntry) => boolean,
): Promise<{ readonly queued: readonly Queued[]; readonly questions: readonly Question[] }> {
  const queued: Queued[] = [];
  const questions: Question[] = [];
  const open = new Map<string, Question>();
  const until = wallMs() + SEARCH_MS;
  for (const note of notes) {
    if (wallMs() > until) break;
    const finds = takes(note) ? await findsFor(ctx, note, FINDS_PER_NOTE) : [];
    const pairs = finds.map((find) => pairOf(find, note)).filter((p) => !asked.has(pairKey(p)));
    if (pairs.length === 0) {
      queued.push({ note, question: null });
      continue;
    }
    const home = JSON.stringify([note.tenantId, note.scope ?? null, note.originProject ?? null]);
    let question = open.get(home);
    if (!question || !fits(question, pairs)) {
      if (questions.length === MAX_QUESTIONS) break;
      question = { pairs: [], outcome: 'waiting' };
      questions.push(question);
      open.set(home, question);
    }
    question.pairs.push(...pairs);
    queued.push({ note, question });
  }
  return { queued, questions };
}

// Only the marks are read; a pair with no allowed label gets no row.
function labelled(pairs: readonly Pair[], reply: string, at: string): SortedPair[] {
  const numbers = pairs.map((_, i) => String(i + 1));
  const marks = readMarks(reply, numbers);
  const sorted = pairs.flatMap(({ older, newer }, i): SortedPair[] => {
    const label = PAIR_LABELS.find((known) => known === marks.get(numbers[i]));
    return label ? [{ older, newer, label, at }] : [];
  });
  if (sorted.length === 0) {
    log.warn(`sleep: the model's answer held no label (${plural(pairs.length, 'pair')} asked)`);
  }
  return sorted;
}

async function askQuestions(
  llm: Llm,
  questions: readonly Question[],
  at: string,
): Promise<SortedPair[]> {
  const sorted: SortedPair[] = [];
  for (const question of questions) {
    const reply = await askModel(llm, questionText(question.pairs), {
      what: 'pair sorting',
      model: MODEL,
      maxTokens: MAX_ANSWER_TOKENS,
      timeoutMs: ASK_TIMEOUT_MS,
      log: (line, opts) => log.warn(`sleep: ${line}`, opts?.fields),
    });
    question.outcome = reply.ok ? 'answered' : 'failed';
    if (!reply.ok && reply.refused) question.outcome = 'refused';
    if (reply.ok) sorted.push(...labelled(question.pairs, reply.text, at));
    else if (reply.stop) break;
  }
  return sorted;
}

const answered = ({ question }: Queued): boolean =>
  question === null || question.outcome === 'answered';

/** The last note before the first that `done` refuses, else `from`. */
function lastDone(
  queued: readonly Queued[],
  done: (item: Queued) => boolean,
  from: EntryCursor,
): EntryCursor {
  const stop = queued.findIndex((item) => !done(item));
  const last = queued[(stop < 0 ? queued.length : stop) - 1]?.note ?? from;
  return { created: last.created, id: last.id };
}

// A question the provider always refuses must not be asked for ever.
function nextMark(queued: readonly Queued[], from: SmallModelMark): SmallModelMark {
  const at = lastDone(queued, answered, from);
  const failed = queued.find((item) => !answered(item))?.question;
  if (failed?.outcome !== 'refused') return { ...at, failures: 0 };
  const moved = at.id !== from.id || at.created !== from.created;
  const failures = moved ? 1 : from.failures + 1;
  if (failures < GIVE_UP_AFTER) return { ...at, failures };
  const past = lastDone(queued, (item) => answered(item) || item.question === failed, from);
  // Count only up to the mark: a later note of that question stays behind a second failed one.
  const reached = queued.findIndex((item) => item.note.id === past.id) + 1;
  const given = queued.slice(0, reached).filter((item) => item.question === failed).length;
  log.warn(
    `sleep: a pair question was refused in ${failures} sleeps in a row; new notes given up: ${given}`,
  );
  return { ...past, failures: 0 };
}

/** The model the environment names, else the person's own plan; a plan is one person's, so a shared
 * store and another tenant get none. */
async function modelFor({ infra, config, tenantId }: SleepContext): Promise<Llm | undefined> {
  if (infra.llm) return infra.llm;
  if (config.sharedStore || tenantId !== DEFAULT_TENANT_ID) return undefined;
  return infra.planLlm?.();
}

async function sortStep(
  ctx: SleepContext,
  store: PairStore,
  step: typeof ALL_NOTES | typeof TYPED_RULES,
): Promise<SortedPair[]> {
  const rulesOnly = step === TYPED_RULES;
  const mark = await store.smallModelMark(step);
  const { notes, after, skipped } = await newNotesAfter(ctx, mark);
  if (skipped > 0 && !rulesOnly) {
    log.warn(`sleep: pair sorting skipped ${skipped} new notes of a long backlog`);
  }
  const takes = rulesOnly ? isLiveUserRule : () => true;
  const { queued, questions } = await planQuestions(ctx, notes, await askedPairs(store), takes);
  const llm = questions.length > 0 ? await modelFor(ctx) : undefined;
  if (questions.length > 0 && !llm) {
    log.warn(
      'smallModel.sortPairs is true but no model is set: ANTHROPIC_API_KEY is not set, neither is ' +
        'HIPPO_LLM_BASE_URL, and no Claude plan was found; pair sorting skipped',
    );
    return [];
  }
  const sorted = llm ? await askQuestions(llm, questions, ctx.infra.clock().toISOString()) : [];
  const next = nextMark(queued, { ...after, failures: mark?.failures ?? 0 });
  await store.noteSortedPairs({ step, mark: next, pairs: sorted });
  return sorted;
}

function countsOf(pairs: readonly SortedPair[]): NonNullable<SleepResult['sortedPairs']> {
  const count = (label: PairLabel): number => pairs.filter((p) => p.label === label).length;
  return { replaced: count('REPLACED'), clash: count('CLASH'), same: count('SAME') };
}

async function sortInto(
  ctx: SleepContext,
  result: Pick<SleepResult, 'sortedPairs'>,
  step: typeof ALL_NOTES | typeof TYPED_RULES,
): Promise<void> {
  const store = pairStoreOf(ctx.store.consolidation);
  if (!store || !(ctx.infra.llm ?? ctx.infra.planLlm)) return;
  const sorted = await sortStep(ctx, store, step);
  if (sorted.length > 0) result.sortedPairs = countsOf(sorted);
}

const sortFailed = <E>(err: E): void =>
  log.warn(`sleep: no pairs were sorted: ${errorMessage(err)}`, errorFields(err));

/** Sorts this sleep's new notes against older ones; a failure is logged and never fails the sleep.
 * With no model to ask, or a store that keeps no pairs, it does nothing. */
export async function sortNewPairs(ctx: SleepContext, result: SleepResult): Promise<void> {
  await sortInto(ctx, result, ALL_NOTES).catch(sortFailed);
}

/** Sorts the typed rules a chat just saved. Never throws, and does nothing while a sleep holds the
 * store: the chat end that started that sleep asks about these rules too. */
export async function sortNewRules(ctx: SleepContext): Promise<Pick<SleepResult, 'sortedPairs'>> {
  const result: Pick<SleepResult, 'sortedPairs'> = {};
  if (!ctx.config.smallModel.sortPairs) return result;
  const run = (): Promise<void> => sortInto(ctx, result, TYPED_RULES);
  await oneSleepPerStore(ctx.store, false, run, () => undefined).catch(sortFailed);
  return result;
}
