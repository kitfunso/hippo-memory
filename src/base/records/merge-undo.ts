// What a store does to its sleep-merged rows when a person or a connector removes one of their
// sources: one rule for hippo.db and an add-on store.
import { ERROR_TAG, generateId, REFINED_TAG, type MemoryEntry } from '../memory/entry.js';
import { savedAtWithout } from '../memory/saved-day.js';
import { isQuarantineScope, isSuperseded } from '../memory/liveness.js';
import {
  derivationPartitionKey,
  derivationScope,
  quarantineScopeFor,
  UNTRUSTED_TAGS,
} from '../scope/recall-scope.js';
import {
  duplicateKey,
  heldTextKeys,
  heldTexts,
  isOldPair,
  mergedHeader,
  mergedText,
} from '../util/same-text.js';
import { ownLeadIn } from '../util/beside-line.js';

/** True for the row a person's edit of the fact `old` wrote. A stated rule can replace a fact too,
 * and is the person's own row. */
export function isFactEdit(
  old: MemoryEntry,
  next: MemoryEntry,
  facts: ReadonlyMap<string, MemoryEntry>,
): boolean {
  return (
    next.confidence === 'verified' &&
    next.source === old.source &&
    next.kind !== 'raw' &&
    next.parents.every((id) => facts.has(id))
  );
}

/** True when an import, and not a person, put `next` in place of `old`: it holds the text of `old`
 * in the form this release stores. A person's own replacement is `verified`. */
export function isImportSwap(old: MemoryEntry, next: MemoryEntry): boolean {
  return isImported(old) && isImported(next) && next.confidence !== 'verified';
}

const isImported = ({ source }: MemoryEntry): boolean => source.startsWith('import:');

/** True for a fact or merged memory whose text a person wrote. A merge without one source text as
 * written is reworded, by a person unless a model marked it. */
export function inPersonsWords(row: MemoryEntry): boolean {
  if (row.confidence === 'verified') return true;
  if (row.source !== 'consolidation' || row.tags.includes(REFINED_TAG)) return false;
  return heldTexts(row).length === 0;
}

/** True for a fact or merged memory that a removal no person asked for leaves whole. */
export function isPersonsRow(row: MemoryEntry): boolean {
  return row.pinned || inPersonsWords(row);
}

/** What a store reads, in the removal's own transaction, before the rows go. */
export interface SourceRemoval {
  /** The rows that go. A merged row among them is no source, so it reaches no other row. */
  readonly gone: readonly MemoryEntry[];
  /** At least each merged row that holds a text of `gone`, or names a row of `gone` or of this
   * list in `parents`. */
  readonly merged: readonly MemoryEntry[];
  /** The rows of `merged` and the rows they name, by where they sit. */
  readonly live: ReadonlyMap<string, MemoryEntry>;
  readonly dormant: ReadonlyMap<string, MemoryEntry>;
  /** True for a text no row may hold any more. */
  readonly rejected?: (text: string) => boolean;
  /** Set when no person asked for the removal: each row of `isPersonsRow` stays, and still counts
   * as a source of the rows above it. */
  readonly unasked?: boolean;
  /** Gets each row that stays for that reason. */
  readonly keptRows?: MemoryEntry[];
}

/** One merged row that goes with its source. */
export interface MergeUndo {
  readonly row: MemoryEntry;
  /** Takes the row's place, live or dormant as it was, with the texts no live source holds. */
  readonly successor: MemoryEntry | null;
  /** The live sources that are left. Each gets the merged row's half-life and last use when they
   * are higher, since the merge cut its own. */
  readonly freedIds: readonly string[];
}

/** The merged rows that must go with `gone`; a row whose every text still has a source stays. */
export function undoMerges(removal: SourceRemoval): MergeUndo[] {
  const gone = new Map(
    removal.gone.filter((row) => row.source !== 'consolidation').map((row) => [row.id, row]),
  );
  const merged = new Map(removal.merged.map((row) => [row.id, row]));
  // Read for each merged row, so worked out once.
  const keyOf = new Map([...gone.values()].map((row) => [row, duplicateKey(row.content)]));
  const settled = new Map<string, Settled>();
  const settle = (row: MemoryEntry): Settled => {
    const known = settled.get(row.id);
    if (known) return known;
    settled.set(row.id, { undo: null, sources: [row.id] }); // ends a ring of parents
    const sources = row.parents.flatMap((id) => {
      const parent = merged.get(id);
      const under = parent && settle(parent);
      return under?.undo ? under.sources : [id];
    });
    const undo = undoMerge(row, new Set(sources), { gone, keyOf }, removal);
    const stays = undo !== null && removal.unasked === true && isPersonsRow(row);
    if (stays) removal.keptRows?.push(row);
    const result = { undo: stays ? null : undo, sources };
    settled.set(row.id, result);
    return result;
  };
  return removal.merged.flatMap((row) => settle(row).undo ?? []);
}

/** A row's undo, with its sources: a merged parent that goes counts as the sources under it. */
interface Settled {
  readonly undo: MergeUndo | null;
  readonly sources: readonly string[];
}

interface GoneSources {
  readonly gone: ReadonlyMap<string, MemoryEntry>;
  /** What each one's text is compared by. */
  readonly keyOf: ReadonlyMap<MemoryEntry, string>;
}

function undoMerge(
  row: MemoryEntry,
  sources: ReadonlySet<string>,
  { gone, keyOf }: GoneSources,
  removal: SourceRemoval,
): MergeUndo | null {
  const { live, dormant, rejected } = removal;
  const leftIds = [...sources].filter((id) => !gone.has(id));
  const left = leftIds.flatMap((id) => live.get(id) ?? dormant.get(id) ?? []);
  const leftKeys = new Set(left.flatMap(heldTextKeys));
  const named = [...sources].flatMap((id) => gone.get(id) ?? []);
  // Sleep's dedupe can leave a source's equal under an id the merged row does not name.
  const equals = [...gone.values()].filter(
    (source) => !ownLeadIn(source) && canMergeInto(row, source),
  );
  const goneKeys = new Set([...named, ...equals].map((source) => keyOf.get(source)));
  const texts = heldTexts(row);
  const own = texts.filter((text) => !leftKeys.has(duplicateKey(text)));
  const cut = texts.filter(
    (text) => rejected?.(text) || (own.includes(text) && goneKeys.has(duplicateKey(text))),
  );
  // An edited or shortened row does not hold its source as written, so any text of its own may be
  // that source's.
  const textKeys = new Set(texts.map(duplicateKey));
  const pair = isOldPair(row) && [...sources].every((id) => row.parents.includes(id));
  const reworded = !pair && named.some((source) => !textKeys.has(duplicateKey(source.content)));
  const suspect = reworded && (own.length > 0 || texts.length === 0);
  if (cut.length === 0 && !suspect) return null;
  const kept = suspect
    ? left.filter((source) => source.source !== 'consolidation').map((source) => source.content)
    : texts.filter((text) => !cut.includes(text));
  // A held or replaced row is not in recall, so nothing carries its texts on.
  if (isSuperseded(row) || isQuarantineScope(row.scope)) {
    return { row, successor: null, freedIds: [] };
  }
  return {
    row,
    successor: successorOf(row, { kept, leftIds, left, gone: [...named, ...equals], live }),
    freedIds: row.pinned || !live.has(row.id) ? [] : leftIds.filter((id) => live.has(id)),
  };
}

/** True when sleep could have merged `source` into `row`, held for review or not. */
function canMergeInto(row: MemoryEntry, source: MemoryEntry): boolean {
  const scope = derivationScope(source.scope);
  const partition = (at: string | null | undefined, { tenantId, originProject }: MemoryEntry) =>
    derivationPartitionKey(tenantId, at, originProject);
  const rowPartition = partition(row.scope, row);
  return [scope, quarantineScopeFor(scope)].some((at) => partition(at, source) === rowPartition);
}

interface Carried {
  readonly kept: readonly string[];
  readonly leftIds: readonly string[];
  readonly left: readonly MemoryEntry[];
  readonly gone: readonly MemoryEntry[];
  readonly live: ReadonlyMap<string, MemoryEntry>;
}

/** The row that takes an undone merge's place; a pinned one keeps every text it may. */
function successorOf(
  row: MemoryEntry,
  { kept, leftIds, left, gone, live }: Carried,
): MemoryEntry | null {
  const atHome = new Set(leftIds.flatMap((id) => live.get(id) ?? []).flatMap(heldTextKeys));
  const texts = row.pinned ? kept : kept.filter((text) => !atHome.has(duplicateKey(text)));
  if (texts.length === 0) return null;
  // The full-text index holds the tags too. A tag that frames the text stays.
  const goneTags = new Set(gone.flatMap((source) => source.tags));
  const leftTags = new Set([...left.flatMap((source) => source.tags), ...UNTRUSTED_TAGS]);
  // A live source it does not name can merge again at the next sleep, and its text is not here.
  const parents = leftIds.filter((id) => row.pinned || !live.has(id));
  const freed = left.filter((source) => !parents.includes(source.id));
  // A source that is gone cannot say whether the error was its own.
  if (left.length < leftIds.length) leftTags.add(ERROR_TAG);
  return {
    ...row,
    earliestAt: savedAtWithout(row, [...gone, ...freed], parents, left),
    id: generateId('sem'),
    content: mergedText(mergedHeader(texts.length), texts),
    tags: row.tags.filter((tag) => leftTags.has(tag) || !goneTags.has(tag)),
    parents,
    conflictsWith: [],
  };
}
