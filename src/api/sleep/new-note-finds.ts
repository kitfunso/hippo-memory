// The notes saved since a small-model step last looked, and the older notes each may stand against.
// Both only read: no search here counts as a recall.

import { EXTRACTED_TAG, REFINED_TAG, type MemoryEntry } from '../../base/memory/entry.js';
import { isKeptForGood } from '../../base/memory/keep-rules.js';
import { isLiveUserRule } from '../../base/memory/rule-replaces.js';
import type { EntryCursor } from '../../base/ports/store/types.js';
import { isLiveMemory } from '../../base/scope/live-memory.js';
import { CLOSED_SCOPE } from '../../base/scope/recall-scope.js';
import { answerKey } from '../../base/util/same-text.js';
import { SECRET_TAGS } from '../../base/util/secret-detect.js';
import { ALL_TENANTS } from '../../base/util/tenant.js';
import { detectInstruction, isInjectedRule } from '../../domain/trust/instruction-detect.js';
import { rankCtxOf, rankRecall, type RankRecallResult } from '../recall/pipeline.js';
import { BAND_RANKED } from '../recall/profiles.js';
import type { SleepContext } from '../types.js';

const MAX_NOTE_CHARS = 2000;
const FIRST_RUN_NOTES = 20;
const BACKLOG_LIMIT = 200;
const BACKLOG_NOTES = 60;
const READ_PAGE = 500;

// Rows hippo wrote from other rows or from a machine's output, which nobody stated as they stand.
const DERIVED_TAGS: ReadonlySet<string> = new Set([
  EXTRACTED_TAG,
  REFINED_TAG,
  'dag-summary',
  'dag-entity-profile',
  'session-digest',
  'git-learned',
  'auto-captured',
  'autolearn',
]);
const MACHINE_SOURCES: ReadonlySet<string> = new Set([
  'tool-failure',
  'autolearn',
  'consolidation',
  'auto-promote',
]);

/** Whether a note may stand in a question: live, short, and saved by a person or an agent. */
function isSortable(note: MemoryEntry): boolean {
  return (
    note.kind === 'distilled' &&
    isLiveMemory(note) &&
    note.scope !== CLOSED_SCOPE &&
    !note.extractedFrom &&
    note.content.length <= MAX_NOTE_CHARS &&
    !MACHINE_SOURCES.has(note.source) &&
    !note.tags.some((tag) => DERIVED_TAGS.has(tag) || SECRET_TAGS.has(tag.toLowerCase())) &&
    // A person may give the agent a standing order; a note that nobody typed may not.
    !(isLiveUserRule(note) ? isInjectedRule(note.content) : detectInstruction(note.content).flagged)
  );
}

// An imported note can be found as an older one, but is never taken as a new one.
const isNewNote = (note: MemoryEntry): boolean =>
  !note.source.startsWith('import:') && !isKeptForGood(note) && isSortable(note);

const savedAfter = (a: EntryCursor, b: EntryCursor): boolean =>
  a.created > b.created || (a.created === b.created && a.id > b.id);

async function* newestFirst(ctx: SleepContext): AsyncGenerator<MemoryEntry> {
  const filter = { tenantId: ALL_TENANTS, kinds: ['distilled'], live: true } as const;
  let after: EntryCursor | undefined;
  do {
    const page = await ctx.store.entriesWhere(filter, { limit: READ_PAGE, newest: true, after });
    yield* page.entries;
    after = page.next ?? undefined;
  } while (after);
}

export interface NewNotes {
  /** Oldest first. */
  readonly notes: readonly MemoryEntry[];
  /** The row the notes follow: the mark, or with no mark the row just before them. */
  readonly after: EntryCursor;
  /** New notes left out of a long backlog. */
  readonly skipped: number;
}

/** The notes of every tenant saved after `mark`; with none, the newest 20. A backlog of more than
 * 200 gives its newest 60. Typed rules are always taken and count toward none of these. */
export async function newNotesAfter(
  ctx: SleepContext,
  mark: EntryCursor | null,
): Promise<NewNotes> {
  let start = { created: mark?.created ?? '', id: mark?.id ?? '' };
  const rules: MemoryEntry[] = [];
  const newest: MemoryEntry[] = [];
  let count = 0;
  // With no mark, the notes follow the row just older than the oldest one taken.
  let taken = false;
  for await (const row of newestFirst(ctx)) {
    if (mark !== null && !savedAfter(row, mark)) break;
    if (mark === null && taken) start = { created: row.created, id: row.id };
    taken = false;
    if (!isNewNote(row)) continue;
    if (isLiveUserRule(row)) rules.push(row);
    else if (mark === null && count === FIRST_RUN_NOTES) continue;
    else {
      count += 1;
      if (newest.length === BACKLOG_LIMIT) continue;
      newest.push(row);
    }
    taken = true;
  }
  if (mark === null && taken) start = { created: '', id: '' };
  const others = newest.slice(0, count > BACKLOG_LIMIT ? BACKLOG_NOTES : newest.length);
  const notes = [...rules, ...others].sort((a, b) => (savedAfter(a, b) ? 1 : -1));
  return { notes, after: start, skipped: count - others.length };
}

// None equals only none, for the scope and the origin project alike.
const sameHome = (a: MemoryEntry, b: MemoryEntry): boolean =>
  a.tenantId === b.tenantId &&
  (a.scope ?? null) === (b.scope ?? null) &&
  (a.originProject ?? null) === (b.originProject ?? null);

/** The finds of `note` in rank order. The ranker keeps one of a note and its extracted
 * fact, and one of two copies of a text, so a row that is no find gives its place to the one it hid. */
async function firstFinds(
  ctx: SleepContext,
  { results, localEntries }: RankRecallResult,
  note: MemoryEntry,
): Promise<MemoryEntry[]> {
  const isFind = (find: MemoryEntry): boolean =>
    sameHome(find, note) && savedAfter(note, find) && isSortable(find);
  const ranked = results.map((result) => result.entry);
  // By id, as a search by meaning can rank a fact whose note the words alone did not load.
  const sourceIds = ranked.flatMap((row) => row.extractedFrom ?? []);
  const loaded = await ctx.store.entriesByIds(sourceIds, note.tenantId);
  const sources = new Map(loaded.map((entry) => [entry.id, entry]));
  const copies = new Map<string, MemoryEntry[]>();
  for (const entry of localEntries) {
    const key = answerKey(entry);
    const held = copies.get(key);
    if (held) held.push(entry);
    else copies.set(key, [entry]);
  }
  const finds = new Map<string, MemoryEntry>();
  for (const row of ranked) {
    const source = sources.get(row.extractedFrom ?? '');
    const hidden = [source, ...(copies.get(answerKey(row)) ?? [])];
    const find = isFind(row) ? row : hidden.find((entry) => entry !== undefined && isFind(entry));
    if (find) finds.set(find.id, find);
  }
  return [...finds.values()];
}

/** Up to `limit` older notes of the note's own tenant, scope and project, best match first; for a
 * typed rule, the older typed rules come before the rest. */
export async function findsFor(
  ctx: SleepContext,
  note: MemoryEntry,
  limit: number,
): Promise<MemoryEntry[]> {
  const ranking = await rankRecall(
    { ...rankCtxOf(ctx), tenantId: note.tenantId },
    {
      query: note.content,
      includeSuperseded: false,
      explicitScope: note.scope,
      scopeMode: 'exact',
      usePhysics: false,
      physicsConfig: ctx.config.physics,
      multihop: false,
      explain: false,
      // The note tops its own query, so MMR would push its near twin down.
      mmr: false,
    },
    BAND_RANKED,
  );
  const finds = await firstFinds(ctx, ranking, note);
  const rules = isLiveUserRule(note) ? finds.filter(isLiveUserRule) : [];
  return [...new Set([...rules, ...finds])].slice(0, limit);
}
