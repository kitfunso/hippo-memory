/** The marks a deleted note leaves: the table, its key and the times. What a mark is made of stands in
 * base/records/forgotten-value.ts. */
import { randomBytes } from 'node:crypto';
import type { MemoryEntry } from '../../../base/memory/entry.js';
import type { ForgottenCheck } from '../../../base/ports/store/rejections.js';
import {
  deletedForms,
  markOf,
  nameRuns,
  placeOf,
  placesOf,
  wordCount,
  wordRuns,
  type ForgottenPlace,
} from '../../../base/records/forgotten-value.js';
import { chunked } from '../../../base/util/chunked.js';
import { identityText } from '../../../base/util/same-text.js';
import { withWriteScopeOr, type RolledBack } from '../../../db/busy.js';
import type { DatabaseSyncLike } from '../../../db/index.js';
import { getMeta, META_KEY } from '../../../db/meta.js';
import { cachedStatement } from '../../../db/statement-cache.js';
import { handleStamp } from '../runtime/handle-clock.js';

/** Where a rejected value counts: as its tombstone does, in every project. */
export const EVERYWHERE: ForgottenPlace = { scope: '', project: '' };

type DeletedRow = Parameters<typeof deletedForms>[0] & Parameters<typeof placeOf>[0];

interface NewMarks {
  readonly tenantId: string;
  readonly row: DeletedRow;
  /** The digest of the tombstone that lifts these marks; unset for a delete. */
  readonly root?: string;
  readonly places?: readonly ForgottenPlace[];
}

function storeKey(db: DatabaseSyncLike): string {
  cachedStatement(db, 'INSERT OR IGNORE INTO meta(key, value) VALUES (?, ?)').run(
    META_KEY.forgottenValuesKey,
    randomBytes(32).toString('hex'),
  );
  return getMeta(db, META_KEY.forgottenValuesKey);
}

/** Marks the words of a deleted row, in the transaction of its delete. False when the row says no
 * word, so nothing keeps it out. */
export function markForgotten(
  db: DatabaseSyncLike,
  { tenantId, row, root = '', places = [placeOf(row)] }: NewMarks,
): boolean {
  const forms = deletedForms(row).map((form) => ({ form, words: wordCount(form) }));
  putMarks(db, { tenantId, root, places }, forms);
  return forms.length > 0;
}

// No text gives a form with a line end in it, so a name and a text of the same words stay apart.
const nameForm = (words: readonly string[]): string => `name\n${words.join(' ')}`;

/** Marks the names of a deleted person, each as its words: no text said before now that holds one is
 * saved again. A length below zero says that the mark is of a name. */
export function markNames(
  db: DatabaseSyncLike,
  tenantId: string,
  names: readonly (readonly string[])[],
): void {
  putMarks(
    db,
    { tenantId, root: '', places: [EVERYWHERE] },
    names.map((words) => ({ form: nameForm(words), words: -words.length })),
  );
}

function putMarks(
  db: DatabaseSyncLike,
  { tenantId, root, places }: Required<Omit<NewMarks, 'row'>>,
  forms: readonly { readonly form: string; readonly words: number }[],
): void {
  if (forms.length === 0) return;
  const key = storeKey(db);
  const now = handleStamp(db);
  const insert = cachedStatement(
    db,
    `INSERT INTO forgotten_values(tenant_id, mark, root, words, forgotten_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(tenant_id, mark, root) DO UPDATE SET
       forgotten_at = MAX(forgotten_at, excluded.forgotten_at)`,
  );
  for (const { form, words } of forms) {
    for (const place of places) {
      insert.run(tenantId, markOf(key, { tenantId, place, form }), root, words, now);
    }
  }
}

/** Marks the words of a row that a person named, and tells it. */
export function markNamed(
  db: DatabaseSyncLike,
  tenantId: string,
  row: MemoryEntry | undefined,
  told: { marked?: true } | undefined,
): void {
  if (row && markForgotten(db, { tenantId, row }) && told) told.marked = true;
}

/** Marks the words of the side a person settled against, found by its id since swept copies stand
 * beside it. A rejected one also counts everywhere, under the digest that lifts it. */
export function markLoser(
  db: DatabaseSyncLike,
  tenantId: string,
  loserId: string,
  gone: { readonly whole: readonly MemoryEntry[]; readonly rejectedDigest: string | undefined },
): boolean {
  const { whole, rejectedDigest: root } = gone;
  const row = whole.find(({ id }) => id === loserId);
  if (row === undefined) return false;
  const places = root === undefined ? undefined : [placeOf(row), EVERYWHERE];
  return markForgotten(db, { tenantId, row, root, places });
}

/** Lets a chat save the words of a rejected value again. */
export function liftMarks(db: DatabaseSyncLike, tenantId: string, digest: string): void {
  cachedStatement(db, 'DELETE FROM forgotten_values WHERE tenant_id = ? AND root = ?').run(
    tenantId,
    digest,
  );
}

/** What the tenant's marks can hold back: each length, with the time of its last delete. */
interface MarksState {
  readonly key: string;
  readonly lengths: readonly { readonly words: number; readonly newest: string }[];
}

// Steps from length to length on the index, so the read does not grow with the marks.
function marksState(db: DatabaseSyncLike, tenantId: string): MarksState {
  // SAFETY: rows follow the selected columns; key is NULL when somebody removed it.
  const rows = cachedStatement(
    db,
    `WITH RECURSIVE len(words) AS (
       SELECT (SELECT MIN(words) FROM forgotten_values WHERE tenant_id = :tenant)
       UNION ALL
       SELECT (SELECT MIN(words) FROM forgotten_values WHERE tenant_id = :tenant AND words > len.words)
       FROM len WHERE len.words IS NOT NULL)
     SELECT words,
       (SELECT MAX(forgotten_at) FROM forgotten_values
        WHERE tenant_id = :tenant AND words = len.words) AS newest,
       (SELECT value FROM meta WHERE key = :key) AS key
     FROM len WHERE words IS NOT NULL`,
  ).all({ tenant: tenantId, key: META_KEY.forgottenValuesKey }) as {
    words: number;
    newest: string;
    key: string | null;
  }[];
  const key = rows[0]?.key ?? null;
  if (key === null) return { key: '', lengths: [] };
  return { key, lengths: rows.map(({ words, newest }) => ({ words, newest })) };
}

/** An unknown time counts as said before the delete. */
export const saidAfter = (saidAt: string | undefined, forgottenAt: string): boolean =>
  Date.parse(saidAt ?? '') > Date.parse(forgottenAt);

/** Whether a note or a person was deleted after this time, or at any time for a text with none. */
export const deletedSince = (
  db: DatabaseSyncLike,
  tenantId: string,
  saidAt: string | undefined,
): boolean => marksState(db, tenantId).lengths.some(({ newest }) => !saidAfter(saidAt, newest));

interface Asked {
  readonly marks: readonly string[];
  readonly saidAt: string | undefined;
}

function marksToAsk(
  { key, lengths }: MarksState,
  tenantId: string,
  { row, projectNames, saidAt, onlyNames }: ForgottenCheck,
): Asked {
  const asked = onlyNames ? lengths.filter(({ words }) => words < 0) : lengths;
  const tried = asked.filter(({ newest }) => !saidAfter(saidAt, newest));
  if (tried.length === 0) return { marks: [], saidAt };
  const places = placesOf(row, projectNames);
  const sizes = tried.map(({ words }) => words);
  const ofNames = sizes.filter((n) => n < 0).map((n) => -n);
  const runs = [
    ...wordRuns(
      row,
      sizes.filter((n) => n > 0),
    ),
    ...nameRuns(identityText(row), ofNames).map(nameForm),
  ];
  const marks = runs.flatMap((form) =>
    places.map((place) => markOf(key, { tenantId, place, form })),
  );
  return { marks, saidAt };
}

function lookUp(db: DatabaseSyncLike, tenantId: string, asked: readonly Asked[]): boolean[] {
  const found = new Map<string, string>();
  for (const chunk of chunked([...new Set(asked.flatMap(({ marks }) => marks))])) {
    // SAFETY: rows follow the selected columns; a mark that joins has at least one time.
    const rows = cachedStatement(
      db,
      `SELECT f.mark AS mark, MAX(f.forgotten_at) AS forgotten_at
       FROM json_each(:marks) AS asked CROSS JOIN forgotten_values AS f
         ON f.tenant_id = :tenant AND f.mark = asked.value
       GROUP BY f.mark`,
    ).all({ tenant: tenantId, marks: JSON.stringify(chunk) }) as {
      mark: string;
      forgotten_at: string;
    }[];
    for (const { mark, forgotten_at } of rows) found.set(mark, forgotten_at);
  }
  return asked.map(({ marks, saidAt }) =>
    marks.some((mark) => {
      const forgottenAt = found.get(mark);
      return forgottenAt !== undefined && !saidAfter(saidAt, forgottenAt);
    }),
  );
}

/** Whether each text holds the words of a deleted note, in order. */
export function forgottenAmong(
  db: DatabaseSyncLike,
  tenantId: string,
  checks: readonly ForgottenCheck[],
): boolean[] {
  const state = marksState(db, tenantId);
  if (state.lengths.length === 0) return checks.map(() => false);
  return lookUp(
    db,
    tenantId,
    checks.map((check) => marksToAsk(state, tenantId, check)),
  );
}

interface Question {
  readonly tenantId: string;
  readonly checks: () => readonly ForgottenCheck[];
}

/** Rolls the scope back when the marks to ask for are not worked out for the marks as they stand. */
class Unasked {
  readonly state: MarksState;
  constructor(state: MarksState) {
    this.state = state;
  }
}

/** A write scope whose callback knows which texts are forgotten. The marks to ask for are worked out
 * with no lock held, and again when another process set or lifted a mark meanwhile. */
export function askInWrite<T, R = never>(
  db: DatabaseSyncLike,
  name: string,
  { tenantId, checks }: Question,
  write: (
    isForgotten: (check: number) => boolean,
    rollback: <V>(value: V) => RolledBack<V>,
  ) => T | RolledBack<R>,
): T | R {
  let ready: { readonly state: string; readonly asked: readonly Asked[] } | undefined;
  for (;;) {
    const done = withWriteScopeOr<T, R | Unasked>(db, name, (rollback) => {
      const state = marksState(db, tenantId);
      if (state.lengths.length === 0) return write(() => false, rollback);
      if (ready?.state !== JSON.stringify(state)) return rollback(new Unasked(state));
      const held = lookUp(db, tenantId, ready.asked);
      return write((check) => held[check], rollback);
    });
    if (!(done instanceof Unasked)) return done;
    const { state } = done;
    const asked = checks().map((check) => marksToAsk(state, tenantId, check));
    ready = { state: JSON.stringify(state), asked };
  }
}
