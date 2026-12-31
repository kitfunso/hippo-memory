// The sleep step of `smallModel.closeOldNote`: the model set for hippo names the stored notes a new
// note makes untrue, and hippo closes each one its rules allow. No note's text changes.

import type { MemoryEntry } from '../../base/memory/entry.js';
import type { Llm } from '../../base/ports/llm.js';
import type { Consolidation } from '../../base/ports/store/consolidation.js';
import type { EntryWrites } from '../../base/ports/store/entry-writes.js';
import { mayClose } from '../../base/scope/may-close.js';
import { isRestrictedScope } from '../../base/scope/recall-scope.js';
import { plural } from '../../base/util/format.js';
import { truncateCodePointSafe } from '../../base/util/limits.js';
import { errorFields, errorMessage, log } from '../../base/util/log.js';
import { redactSecretsWide } from '../../base/util/secret-detect.js';
import { readMarks } from '../../domain/llm/marks.js';
import { reportRemoval } from '../memories/removal.js';
import type { SleepContext } from '../types.js';
import { findsFor } from './new-note-finds.js';
import { askAboutNewNotes, shown } from './note-questions.js';
import type { ClosedOldNote, SleepResult } from './sleep.js';

const STEP = 'closeOldNote';
const FINDS_PER_NOTE = 10;
const WORD_CHARS = 60;
const NUMBERS = /^\d+(?:\s*,\s*\d+)*$/;
// Anything that could start a line of its own, in a terminal or in the sleep log.
const UNPRINTABLE = /[\p{C}\p{Zl}\p{Zp}]+/gu;

const PROMPT = [
  'A team keeps short notes. For each case below, a new note is about to be saved, and a search has ' +
    'found some notes that are stored already. Name the stored notes that say something that is no ' +
    'longer true once the new note is true, because the new note tells how that same thing is now. ' +
    'If all stored notes are still true, write none.',
  '',
  '{cases}',
  '',
  'Answer with one line for each case and nothing else, in this form:',
  '<case>: <the numbers of the notes, with commas between them, or the word none>',
  '',
].join('\n');

/** A new note and the older notes the model may name for it. */
interface Case {
  readonly note: MemoryEntry;
  readonly stored: readonly MemoryEntry[];
}

type CloseStore = Required<Pick<Consolidation, 'smallModelMark' | 'noteSortedPairs'>> &
  Required<Pick<EntryWrites, 'closeOldNote'>>;

function closeStoreOf({ store }: SleepContext): CloseStore | null {
  const { smallModelMark, noteSortedPairs } = store.consolidation;
  const { closeOldNote } = store.entryWrites;
  if (!smallModelMark || !noteSortedPairs || !closeOldNote) return null;
  return {
    smallModelMark: smallModelMark.bind(store.consolidation),
    noteSortedPairs: noteSortedPairs.bind(store.consolidation),
    closeOldNote: closeOldNote.bind(store.entryWrites),
  };
}

function caseText({ note, stored }: Case, i: number): string {
  const listed = stored.map((old, k) => `${k + 1}. ${shown(old, redactSecretsWide)}`);
  const head = [`Case ${i + 1}`, `New note: ${shown(note, redactSecretsWide)}`, 'Stored notes:'];
  return [...head, ...listed].join('\n');
}

// A replacer function, so that a `$` in a note stays as written.
const questionText = (cases: readonly Case[]): string =>
  PROMPT.replace('{cases}', () => cases.map(caseText).join('\n\n'));

// A line with any other mark, or with one number outside the list, names nothing.
function picked(mark: string | undefined, stored: readonly MemoryEntry[]): MemoryEntry[] {
  if (mark === undefined || !NUMBERS.test(mark)) return [];
  const named = [...new Set(mark.split(',').map(Number))].map((n) => stored[n - 1]);
  return named.every((old) => old !== undefined) ? named : [];
}

const firstWords = (note: MemoryEntry): string =>
  truncateCodePointSafe(redactSecretsWide(note.content).replace(UNPRINTABLE, ' '), WORD_CHARS);

// Ids only for a restricted scope or another tenant than the one sleeping.
function reported(ctx: SleepContext, old: MemoryEntry, next: MemoryEntry): ClosedOldNote {
  const ids = { oldId: old.id, newId: next.id, tenantId: old.tenantId };
  if (old.tenantId !== ctx.tenantId) return { ...ids, otherTenant: true };
  if (isRestrictedScope(old.scope)) return ids;
  return { ...ids, oldText: firstWords(old), newText: firstWords(next) };
}

interface Step {
  readonly ctx: SleepContext;
  readonly store: CloseStore;
  readonly result: Pick<SleepResult, 'closedOld'>;
}

async function closeOne(
  { ctx, store, result }: Step,
  old: MemoryEntry,
  next: MemoryEntry,
): Promise<void> {
  try {
    const merged: MemoryEntry[] = [];
    const closed = await store.closeOldNote({
      tenantId: old.tenantId,
      actor: ctx.actor.subject,
      oldId: old.id,
      newId: next.id,
      oldText: old.content,
      newText: next.content,
      alongside: merged,
    });
    if (!closed) return;
    (result.closedOld ??= []).push(reported(ctx, old, next));
    // The rows stay here under the newer text, so only their shared copies go.
    const own = { ...ctx, tenantId: old.tenantId };
    await reportRemoval(own, [old], merged, { promoted: 'keep', replaced: true, unasked: true });
  } catch (err) {
    log.warn(`sleep: closing ${old.id} failed: ${errorMessage(err)}`, errorFields(err));
  }
}

async function closeNamed(step: Step, cases: readonly Case[], reply: string): Promise<void> {
  const keys = cases.map((_, i) => String(i + 1));
  const marks = readMarks(reply, keys);
  if (marks.size === 0) {
    const asked = plural(cases.length, 'case');
    log.warn(`sleep: the model's answer held no readable line (${asked} asked)`);
  }
  for (const [i, { note, stored }] of cases.entries()) {
    for (const old of picked(marks.get(keys[i]), stored)) await closeOne(step, old, note);
  }
}

async function closeStep(step: Step, llm: Llm): Promise<void> {
  const { ctx, store } = step;
  const mark = await store.smallModelMark(STEP);
  const next = await askAboutNewNotes<Case>(ctx, llm, mark, {
    what: 'closing old notes',
    noun: 'an old-note question',
    casesOf: async (note) => {
      const finds = await findsFor(ctx, note, FINDS_PER_NOTE);
      const stored = finds.filter((old) => mayClose(old, note));
      return stored.length > 0 ? [{ note, stored }] : [];
    },
    textOf: questionText,
    answered: (cases, reply) => closeNamed(step, cases, reply),
  });
  await store.noteSortedPairs({ step: STEP, mark: next, pairs: [] });
}

/** Closes each older note the model says a new one replaced; a failure is logged and never fails the
 * sleep. Nothing in the global store, which `supersede --undo` cannot reach, or under review. */
export async function closeOldNotes(
  ctx: SleepContext,
  result: Pick<SleepResult, 'closedOld'>,
): Promise<void> {
  if (ctx.reach?.isGlobal || ctx.config.review.enabled) return;
  const { llm } = ctx.infra;
  const store = closeStoreOf(ctx);
  if (!llm || !store) return;
  try {
    await closeStep({ ctx, store, result }, llm);
  } catch (err) {
    log.warn(`sleep: no old note was closed: ${errorMessage(err)}`, errorFields(err));
  }
}
