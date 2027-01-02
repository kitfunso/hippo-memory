/** Memory importers for Hippo.
 *  Imports memories from ChatGPT, Claude, Cursor, generic files, and structured markdown. */

import { ALL_TENANTS, DEFAULT_TENANT_ID, type TenantId } from '../../base/util/tenant.js';
import { CHURN_STALE_TAG, createMemory, Layer, MemoryEntry } from '../../base/memory/entry.js';
import { duplicateKey, heldTextKeys, identityText } from '../../base/util/same-text.js';
import { getGlobalRoot } from '../../host/global-store.js';
import { RejectedValueError } from '../../base/errors/api-errors.js';
import { loadConfig } from '../../host/config-file.js';
import { vetSecrets } from '../../base/util/secret-detect.js';
import { truncateWithEllipsis } from '../../base/util/ellipsize.js';
import { MAX_CONTENT_LEN, truncateCodePointSafe } from '../../base/util/limits.js';
import { log } from '../../base/util/log.js';
import { FILE_MARKS } from '../../base/util/trust-tags.js';
import { framedText } from '../../domain/trust/instruction-detect.js';
import { CLI_ACTOR } from '../../base/scope/actor.js';
import type { CopySwap, EntryWrites, RowSwap } from '../../base/ports/store/entry-writes.js';
import type { Rejections } from '../../base/ports/store/rejections.js';
import type { Sharing } from '../../base/ports/store/sharing.js';
import type { Clock } from '../../base/ports/infra.js';
import { markStale } from '../../base/memory/stale-mark.js';

/** Below this length a chunk holds nothing worth recalling. */
const MIN_IMPORT_CHARS = 10;
/** How much of a cut memory its warning quotes, so the user can find it. */
const TRUNCATED_PREVIEW_CHARS = 60;
/** An older release kept this much of an imported note, with no mark where it cut. */
const OLD_IMPORT_CHARS = 1000;

export interface ImportResult {
  total: number; // entries found in source
  imported: number; // actually imported (after dedup)
  skipped: number; // skipped as duplicates or too short
  /**
   * Entries refused by the rejection-value guard, kept apart from `skipped` (dedup) so a tombstoned
   * value is distinguishable in summaries. Optional because `ImportResult` is exported from the
   * package root and a required field breaks existing consumers; read sites use `?? 0`.
   */
  rejected?: number;
  /** K1 vault import: rows archived this run (changed + source-deleted). In a dryRun this is the would-be count (a true
   *  deletion-sync preview). */
  archived?: number;
  /** Ids of the facts and merged memories that stayed when their note was archived, since a person
   * pinned or edited them. */
  keptRows?: string[];
  /** Entries stored with secret-shaped text redacted; optional for the same published-surface
   * reason as `rejected`. */
  redacted?: number;
  entries: MemoryEntry[];
}

export interface ImportOptions {
  dryRun?: boolean;
  global?: boolean;
  extraTags?: string[];
  hippoRoot: string;
  /** The tenant written as, DEFAULT_TENANT_ID when left out: the dedup read counts only its
   * entries, except under `global`, which counts every tenant's. */
  tenantId?: string;
  /**
   * K1 vault import only: logical vault name for the `vault:<name>` tag and `artifactRef` key.
   * REQUIRED by importVault (throws if missing or blank), because it keys the destructive deletion
   * sync and two vaults sharing a basename would clobber each other. LIKE-escaped by the loader.
   */
  name?: string;
  /** K1 vault import only. Memory scope stamped on every imported note. Defaults to null
   * (unscoped) when unset. */
  scope?: string;
  /** Leaves out the pins of a hippo export. */
  noPins?: boolean;
}

/** A port call answered at once: the published importers return their result, never a Promise. */
type AtOnce<F> = F extends (...args: infer A) => Promise<infer R> ? (...args: A) => R : never;

/** The port calls an import makes on its folder's store, answered at once; a composition root
 * builds them. */
export interface ImportFiles {
  /** Creates the store's files when they are missing, as a first import to the global store
   * needs. */
  readonly ensure: () => void;
  readonly writeEntry: AtOnce<EntryWrites['writeEntry']>;
  readonly refusedAmong: AtOnce<Rejections['refusedAmong']>;
  readonly textKeysHolding: AtOnce<Sharing['textKeysHolding']>;
  readonly swapCopies: (swap: CopySwap) => void;
  /** For each of `texts`, true when a person replaced or invalidated each row that holds it. */
  readonly setAsideAmong: (tenantId: TenantId, texts: readonly string[]) => boolean[];
}

/** The folder an import writes to and its store's calls; a composition root builds it. */
export interface ImportTarget {
  readonly root: string;
  /** Runs the import's writes as one batch on the store's calls it hands `run`, which for
   * hippo.db open it once. */
  readonly batch: <T>(run: (files: ImportFiles) => T) => T;
  /** The root's clock, which stamps each imported memory. */
  readonly clock: Clock;
}

/** `ImportOptions` with the store the import writes to. */
export type TargetedImport = ImportOptions & {
  readonly target: ImportTarget;
};

/** The folder an import writes to: the operator's global store under `global`, else `hippoRoot`. */
export function importRoot(options: ImportOptions): string {
  return options.global ? getGlobalRoot() : options.hippoRoot;
}

/** What holds an exported note back: who may read it, how sure it is, and its marks. */
export interface HeldBack {
  readonly scope: string | null;
  readonly confidence: MemoryEntry['confidence'];
  /** Tags that frame the note as untrusted or keep it out of ambient context. */
  readonly tags: readonly string[];
  readonly staleMarks: readonly string[];
}

/** What a hippo export says about its row, which a new note cannot know. */
export interface Kept {
  readonly pinned: boolean;
  /** UTC ISO text, left out when the row holds no date of the past. */
  readonly created?: string;
  readonly validFrom?: string;
  /** Set on what the agent said by itself. */
  readonly artifactRef?: string;
}

/** One note to import. */
export interface ImportChunk {
  readonly text: string;
  /** The rows an older release made of it, which the import replaces. */
  readonly was?: readonly string[];
  /** The whole note as another release or flag stores it: a rejection of one refuses the note. */
  readonly alsoStoredAs?: readonly string[];
  /** The note with its lead-in as a row holds it: a store with that row holds the note. */
  readonly sameAs?: string;
  /** The note without the lines of these rows of `was`, or null when that leaves no note. */
  readonly without?: (rows: ReadonlySet<string>) => ImportChunk | null;
  /** A tag for this note alone, such as its section. */
  readonly tag?: string;
  /** What held the note back in the hippo store it was exported from. */
  readonly held?: HeldBack;
  /** The pin, the dates and the agent mark it had there. */
  readonly kept?: Kept;
}

/** Texts that every older release stored as they are. */
export function plainChunks(texts: readonly string[]): ImportChunk[] {
  return texts.map((text) => ({ text }));
}

/** Given an array of chunks, deduplicate against existing memories, create MemoryEntry objects, write them
 *  (unless dry-run), and return a result. `marks` say that others can have written the file; the row
 *  of a hippo export has its own. */
export function importEntriesInto(
  chunks: readonly ImportChunk[],
  source: string,
  tags: string[],
  options: TargetedImport,
  marks: readonly string[] = [],
): ImportResult {
  const baseHalfLifeDays = loadConfig(options.target.root).defaultHalfLifeDays;
  const tagsOf = (tag?: string): readonly string[] => (tag ? [...tags, tag] : tags);
  const newEntry: ChunkSource['newEntry'] = (chunk, { tag, held, kept }) => {
    const origin = kept ? [] : marks;
    const allTags = [...new Set([...tagsOf(tag), ...(options.extraTags ?? []), ...origin])];
    const made = createImportEntry({ chunk, source, allTags, options, baseHalfLifeDays });
    const entry = { ...made, ...kept };
    return held ? holdBack(entry, held) : entry;
  };

  // One batch, so the store opens once however many chunks land: each write, or a dry run's guard
  // probe, shares its handle.
  return options.target.batch((files) =>
    importChunks(chunks, openImportTarget(options, files), options, { newEntry, tagsOf }),
  );
}

interface ChunkSource {
  readonly newEntry: (
    chunk: string,
    from: Pick<ImportChunk, 'tag' | 'held' | 'kept'>,
  ) => MemoryEntry;
  /** The importer's own tags of a note, without the ones its caller adds. */
  readonly tagsOf: (tag?: string) => readonly string[];
}

function importChunks(
  chunks: readonly ImportChunk[],
  target: OpenImport,
  options: TargetedImport,
  from: ChunkSource,
): ImportResult {
  let imported = 0;
  let skipped = 0;
  let rejected = 0;
  let redacted = 0;
  const entries: MemoryEntry[] = [];

  const prepared = chunks.map((chunk) => withoutTakenOut(chunk, target, options));
  const notes = new Set(prepared.map(({ chunk }) => duplicateKey(chunk)));
  const replaceOldForms = ({ chunk: note, was, tag }: PreparedChunk): void => {
    if (options.dryRun) return;
    const old = oldFormsOf(note, was).filter(
      // A text this very import holds as a note of its own is no old form.
      (form) => form.length >= MIN_IMPORT_CHARS && !notes.has(duplicateKey(form)),
    );
    const rows = old.map((form) => from.newEntry(form, { tag }));
    if (rows.length > 0) supersedeOldForms(target.files, note, rows, from.tagsOf(tag));
  };

  for (const note of prepared) {
    const { chunk, alsoStoredAs, sameAs, takenOut, wasRedacted } = note;
    const skip = skipReason(chunk, sameAs, target);
    if (skip !== null || takenOut === 'skipped') {
      replaceOldForms(note);
      skipped++;
      continue;
    }

    const entry = from.newEntry(chunk, note);
    if (takenOut === 'rejected' || !writeOrProbeImport(target, entry, alsoStoredAs, options)) {
      rejected++;
      continue;
    }
    // Add to existing so subsequent chunks dedup against freshly imported ones
    target.written.add(duplicateKey(chunk));
    replaceOldForms(note);

    entries.push(entry);
    imported++;
    if (wasRedacted) redacted++;
  }

  warnLeftOut(prepared);
  return { total: chunks.length, imported, skipped, rejected, redacted, entries };
}

function warnLeftOut(notes: readonly PreparedChunk[]): void {
  const lines = notes.reduce((sum, { leftOut }) => sum + leftOut, 0);
  if (lines === 0) return;
  const what = lines === 1 ? 'line' : 'lines';
  log.warn(`import: ${lines} rejected, replaced or invalidated ${what} left out of longer notes.`);
}

/** How the import counts a text that a person took out; a replaced or invalidated one is skipped. */
type TakenOut = 'rejected' | 'skipped';

type PreparedChunk = ReturnType<typeof prepareImportChunk> & {
  /** Set when a person's decisions leave nothing of the note. */
  readonly takenOut: TakenOut | null;
  /** How many lines a person took out are cut from it. */
  readonly leftOut: number;
};

const lineCount = (text: string): number => text.split('\n').filter((l) => l.trim()).length;

/** Which of `texts` a person took out as a note of its own, and how each counts. */
function takenOutAmong(
  texts: readonly string[],
  { files, tenantId }: OpenImport,
  options: ImportOptions,
): ReadonlyMap<string, TakenOut> {
  const forms = texts.flatMap((text) => {
    const { content } = vetSecrets(text);
    return [content, ...oldCutOf(content)].map((form) => ({ text, content: form }));
  });
  const writtenAs = (options.global ? undefined : options.tenantId) ?? DEFAULT_TENANT_ID;
  const refused = files.refusedAmong(
    forms.map(({ content }) => ({ tenantId: writtenAs, entryId: '', content })),
  );
  const setAside = files.setAsideAmong(
    tenantId,
    forms.map(({ content }) => content),
  );
  const among = (hits: readonly boolean[], how: TakenOut) =>
    forms.filter((_, i) => hits[i]).map(({ text }) => [text, how] as const);
  return new Map([...among(setAside, 'skipped'), ...among(refused, 'rejected')]);
}

const countOf = (
  forms: readonly string[],
  takenOut: ReadonlyMap<string, TakenOut>,
): TakenOut | null =>
  (['rejected', 'skipped'] as const).find((how) => forms.some((f) => takenOut.get(f) === how)) ??
  null;

/** The chunk made ready, without the lines a person took out as notes of their own. */
function withoutTakenOut(
  chunk: ImportChunk,
  target: OpenImport,
  options: ImportOptions,
): PreparedChunk {
  const { text, was = [], alsoStoredAs = [], without } = chunk;
  const whole = [text, ...alsoStoredAs];
  const decided = takenOutAmong([...whole, ...was], target, options);
  const rows = was.filter((row) => decided.has(row));
  const asIs = (takenOut: TakenOut | null) => ({
    ...prepareImportChunk(chunk),
    takenOut,
    leftOut: 0,
  });
  const ofWhole = countOf(whole, decided);
  if (ofWhole !== null || rows.length === 0 || without === undefined) return asIs(ofWhole);
  const rest = without(new Set(rows));
  if (rest === null) return asIs(countOf(rows, decided));
  const left = [rest.text, ...(rest.alsoStoredAs ?? [])];
  return {
    ...prepareImportChunk({ ...rest, tag: chunk.tag, held: chunk.held, kept: chunk.kept }),
    takenOut: countOf(left, takenOutAmong(left, target, options)),
    leftOut: lineCount(text) - lineCount(rest.text),
  };
}

function supersedeOldForms(
  files: ImportFiles,
  note: string,
  old: readonly MemoryEntry[],
  importerTags: readonly string[],
): void {
  files.swapCopies({
    tenantId: old[0].tenantId,
    actor: CLI_ACTOR,
    texts: [...old.map((form) => form.content), note],
    pick: (rows) => oldFormSwaps(rows, note, old, importerTags),
  });
}

/** Each text an older release can have stored of `note`. */
function oldFormsOf(note: string, was: readonly string[]): string[] {
  return [...oldCutOf(note), ...was.flatMap((form) => [form, ...oldCutOf(form)])];
}

/** What an older release stored of a long `note`; empty when it stored the note whole. */
function oldCutOf(note: string): string[] {
  if (note.length <= OLD_IMPORT_CHARS) return [];
  // The cut could split an emoji, and hippo.db stores the half as U+FFFD, as this round trip does.
  return [Buffer.from(note.slice(0, OLD_IMPORT_CHARS)).toString()];
}

/** What a person's change to a row would set apart from the row the import wrote. */
const SET_BY_IMPORT = [
  'content',
  'source',
  'layer',
  'kind',
  'scope',
  'owner',
  'confidence',
  'pinned',
  'starred',
  'outcomePositive',
  'outcomeNegative',
] as const satisfies readonly (keyof MemoryEntry)[];

/** True when `row` is still as an import of `form` left it: every tag of the importer is there, and
 * none that the whole note would lose. */
function isUntouched(
  row: MemoryEntry,
  form: MemoryEntry,
  importerTags: readonly string[],
): boolean {
  return (
    SET_BY_IMPORT.every((key) => row[key] === form[key]) &&
    !row.leadIn &&
    importerTags.every((tag) => row.tags.includes(tag)) &&
    row.tags.every((tag) => tag === CHURN_STALE_TAG || form.tags.includes(tag))
  );
}

/** Pairs each untouched row of an `old` form with a row that holds the whole `note` for the same
 * readers. */
function oldFormSwaps(
  rows: readonly MemoryEntry[],
  note: string,
  old: readonly MemoryEntry[],
  importerTags: readonly string[],
): RowSwap[] {
  const key = duplicateKey(note);
  const wholes = rows.filter((row) => duplicateKey(identityText(row)) === key);
  return rows
    .filter((row) => old.some((form) => isUntouched(row, form, importerTags)))
    .flatMap(({ id, scope, kind, originProject }) => {
      const whole = wholes.find(
        (row) => row.scope === scope && row.kind === kind && row.originProject === originProject,
      );
      return whole ? [{ id, newId: whole.id }] : [];
    });
}

interface OpenImport {
  readonly targetRoot: string;
  readonly files: ImportFiles;
  /** Whose rows a chunk is checked against. */
  readonly tenantId: TenantId;
  /** Keys of the chunks this run wrote, or would write on a dry run. */
  readonly written: Set<string>;
}

/** The store the import writes to, made ready. */
function openImportTarget(
  { global, tenantId, target }: TargetedImport,
  files: ImportFiles,
): OpenImport {
  if (global) files.ensure();
  const scope = global ? ALL_TENANTS : (tenantId ?? DEFAULT_TENANT_ID);
  return { targetRoot: target.root, files, tenantId: scope, written: new Set() };
}

function skipReason(
  chunk: string,
  sameAs: string | undefined,
  target: OpenImport,
): 'too-short' | 'duplicate' | null {
  if (!chunk || chunk.length < MIN_IMPORT_CHARS) return 'too-short';
  const forms = sameAs === undefined ? [chunk] : [chunk, sameAs];
  if (target.written.has(duplicateKey(chunk)) || storeHolds(target, forms)) return 'duplicate';
  return null;
}

/** Only the rows holding a form's words can hold it, so the store is asked for those alone. */
function storeHolds({ files, tenantId }: OpenImport, forms: readonly string[]): boolean {
  const keys = forms.map(duplicateKey);
  return files
    .textKeysHolding({ tenantId }, forms)
    .some((row) => heldTextKeys(row).some((held) => keys.includes(held)));
}

/** The secret-vetted chunk, cut at the length `hippo remember` takes, its other forms, and whether
 * vetting changed it. */
function prepareImportChunk(source: ImportChunk) {
  const { text, was = [], alsoStoredAs = [], held, kept, tag } = source;
  const original = text.trim();
  const trimmed = vetSecrets(original).content;
  const wasRedacted = trimmed !== original;
  const chunk = truncateCodePointSafe(trimmed, MAX_CONTENT_LEN);
  if (chunk !== trimmed) {
    const start = framedText(FILE_MARKS, truncateWithEllipsis(trimmed, TRUNCATED_PREVIEW_CHARS));
    log.warn(`imported memory truncated from ${trimmed.length} to ${chunk.length} chars: ${start}`);
  }
  const vetted = (forms: readonly string[]) => forms.map((form) => vetSecrets(form).content);
  const sameAs = source.sameAs === undefined ? undefined : vetSecrets(source.sameAs).content;
  const forms = { was: vetted(was), alsoStoredAs: vetted(alsoStoredAs), sameAs };
  return { chunk, ...forms, held, kept, tag, wasRedacted };
}

interface CreateImportEntryOptions {
  readonly chunk: string;
  readonly source: string;
  readonly allTags: string[];
  readonly options: TargetedImport;
  readonly baseHalfLifeDays: number;
}

function createImportEntry({
  chunk,
  source,
  allTags,
  options,
  baseHalfLifeDays,
}: CreateImportEntryOptions): MemoryEntry {
  // kind defaults to 'distilled': these exports are curated user pastes, not raw transcripts from a
  // system of record (see MEMORY_ENVELOPE.md). The write must use the same tenant as the scoped
  // dedup read above: global=true writes host-wide, global=false writes to options.tenantId.
  return createMemory(
    chunk,
    {
      layer: Layer.Episodic,
      tags: allTags,
      source,
      confidence: 'observed',
      tenantId: options.global ? undefined : options.tenantId,
      baseHalfLifeDays,
    },
    options.target.clock(),
  );
}

/** The imported `entry`, held back as its row was in the store it came from. */
function holdBack(entry: MemoryEntry, held: HeldBack): MemoryEntry {
  const { scope, confidence, staleMarks } = held;
  const tags = [...new Set([...entry.tags, ...held.tags])];
  return staleMarks.reduce((row, mark) => markStale(row, mark), {
    ...entry,
    scope,
    confidence,
    tags,
  });
}

/** Writes the entry, or on a dry run only probes the guard; false when the rejection of any form
 * of the note refuses it. */
function writeOrProbeImport(
  target: OpenImport,
  entry: MemoryEntry,
  alsoStoredAs: readonly string[],
  options: ImportOptions,
): boolean {
  const { files } = target;
  const tenantId = entry.tenantId ?? DEFAULT_TENANT_ID;
  const forms = [entry.content, ...alsoStoredAs].flatMap((form) => [form, ...oldCutOf(form)]);
  const checks = forms.map((content) => ({ tenantId, entryId: entry.id, content }));
  if (files.refusedAmong(checks).includes(true)) return false;
  if (options.dryRun) return true;
  // A rejection refuses one chunk, not the whole import, so siblings still land.
  try {
    files.writeEntry({ entry, actor: CLI_ACTOR });
  } catch (err) {
    if (err instanceof RejectedValueError) return false;
    throw err;
  }
  return true;
}
