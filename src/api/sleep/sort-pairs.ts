// The last step of a sleep with `smallModel.sortPairs` on: the model set for hippo says how each new
// note stands to an older one. It only reports: no note and no search result changes.

import type { MemoryEntry } from '../../base/memory/entry.js';
import type { Llm } from '../../base/ports/llm.js';
import {
  PAIR_LABELS,
  type Consolidation,
  type PairLabel,
  type SortedPair,
} from '../../base/ports/store/consolidation.js';
import { plural } from '../../base/util/format.js';
import { errorFields, errorMessage, log } from '../../base/util/log.js';
import { redactSecretsStrict } from '../../base/util/secret-detect.js';
import { readMarks } from '../../domain/llm/marks.js';
import type { SleepContext } from '../types.js';
import { findsFor } from './new-note-finds.js';
import { askAboutNewNotes, shown } from './note-questions.js';
import type { SleepResult } from './sleep.js';

const STEP = 'sortPairs';
const FINDS_PER_NOTE = 3;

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
    text: `Note 1: ${shown(older, redactSecretsStrict)}\nNote 2: ${shown(newer, redactSecretsStrict)}`,
  };
}

const pairKey = ({ older, newer }: Pick<SortedPair, 'older' | 'newer'>): string =>
  older < newer ? `${older} ${newer}` : `${newer} ${older}`;

function questionText(pairs: readonly Pair[]): string {
  const cases = pairs.map((pair, i) => `Pair ${i + 1}\n${pair.text}`).join('\n\n');
  // A replacer function, so that a `$` in a note stays as written.
  return PROMPT.replace('{cases}', () => cases);
}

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

async function sortStep(ctx: SleepContext, llm: Llm, store: PairStore): Promise<SortedPair[]> {
  const mark = await store.smallModelMark(STEP);
  const asked = await askedPairs(store);
  const sorted: SortedPair[] = [];
  const next = await askAboutNewNotes<Pair>(ctx, llm, mark, {
    what: 'pair sorting',
    noun: 'a pair question',
    casesOf: async (note) =>
      (await findsFor(ctx, note, FINDS_PER_NOTE))
        .map((find) => pairOf(find, note))
        .filter((pair) => !asked.has(pairKey(pair))),
    textOf: questionText,
    answered: (pairs, reply) => {
      sorted.push(...labelled(pairs, reply, ctx.infra.clock().toISOString()));
    },
  });
  await store.noteSortedPairs({ step: STEP, mark: next, pairs: sorted });
  return sorted;
}

function countsOf(pairs: readonly SortedPair[]): NonNullable<SleepResult['sortedPairs']> {
  const count = (label: PairLabel): number => pairs.filter((p) => p.label === label).length;
  return { replaced: count('REPLACED'), clash: count('CLASH'), same: count('SAME') };
}

/** Sorts this sleep's new notes against older ones; a failure is logged and never fails the sleep.
 * With no model set, or a store that keeps no pairs, it does nothing. */
export async function sortNewPairs(ctx: SleepContext, result: SleepResult): Promise<void> {
  const { llm } = ctx.infra;
  const store = pairStoreOf(ctx.store.consolidation);
  if (!llm || !store) return;
  try {
    const sorted = await sortStep(ctx, llm, store);
    if (sorted.length > 0) result.sortedPairs = countsOf(sorted);
  } catch (err) {
    log.warn(`sleep: no pairs were sorted: ${errorMessage(err)}`, errorFields(err));
  }
}
