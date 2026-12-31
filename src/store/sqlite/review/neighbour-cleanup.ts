/** Takes a text that a person removed out of the sentences that other lines keep beside them. */
import { SUPERSEDED_TAG } from '../../../base/memory/stale-mark.js';
import { besideParts, IS_BESIDE_SQL } from '../../../base/util/beside-line.js';
import {
  deletedForms,
  heldForms,
  holdsForm,
  placeOf,
  wordRuns,
  type ForgottenPlace,
} from '../../../base/records/forgotten-value.js';
import { markMirrorsDue } from '../../../db/due-mirrors.js';
import type { DatabaseSyncLike } from '../../../db/index.js';
import { getMeta, META_KEY } from '../../../db/meta.js';
import { cachedStatement } from '../../../db/statement-cache.js';
import { readEntriesByIds } from '../entries/entry-reads.js';
import { replaceFtsRows } from '../entries/entry-row.js';
import { handleSqlStamp } from '../runtime/handle-clock.js';
import { parseJsonArray } from '../runtime/rows.js';

/** A row whose words go. */
export type RemovedRow = Parameters<typeof deletedForms>[0] & Parameters<typeof placeOf>[0];

interface Replacement {
  readonly tenantId: string;
  readonly id: string;
  readonly newId: string;
  readonly says?: string;
}

// SAFETY: every read cast to this row selects all its keys; scripts/checks/check-row-casts.mjs proves it.
interface BesideRow {
  readonly id: string;
  readonly content: string;
  readonly lead_in: string;
  readonly tags_json: string;
  readonly scope: string | null;
}

/** Whether a store has ever kept neighbours, so a removal in another one costs one point read. */
export const keepsNeighbours = (db: DatabaseSyncLike): boolean =>
  getMeta(db, META_KEY.neighboursKept) !== '';

const BESIDE_ROWS =
  'SELECT id, content, lead_in, tags_json, scope FROM memories ' +
  `WHERE tenant_id = ? AND lead_in IS NOT NULL AND ${IS_BESIDE_SQL}`;

/** Takes the neighbours off `rows` in the caller's transaction. */
function clearRows(db: DatabaseSyncLike, rows: readonly BesideRow[]): void {
  if (rows.length === 0) return;
  const ids = rows.map(({ id }) => id);
  const list = JSON.stringify(ids);
  const listed = 'IN (SELECT value FROM json_each(?))';
  cachedStatement(db, `UPDATE memories SET lead_in = NULL, updated_at = ? WHERE id ${listed}`).run(
    handleSqlStamp(db),
    list,
  );
  cachedStatement(db, `DELETE FROM memory_vectors WHERE memory_id ${listed}`).run(list);
  const texts = rows.map(({ id, content, tags_json }) => {
    return { id, content, tags: parseJsonArray(tags_json) };
  });
  replaceFtsRows(db, texts, ids);
  markMirrorsDue(db, ids);
}

/** Clears the neighbours of these rows; a lead-in that a person gave stays. */
export function clearNeighboursOf(
  db: DatabaseSyncLike,
  tenantId: string,
  ids: readonly string[],
): void {
  if (ids.length === 0) return;
  const rows = cachedStatement(db, `${BESIDE_ROWS} AND id IN (SELECT value FROM json_each(?))`).all(
    tenantId,
    JSON.stringify(ids),
  ) as BesideRow[];
  clearRows(db, rows);
}

/** Whether a sentence holds words of `forms` that the text in their place does not say. */
function holdsGone(content: string, forms: readonly string[], says: string): boolean {
  const held = heldForms({ content }, forms);
  return held.length > 0 && heldForms({ content: says }, held).length < held.length;
}

/** Clears the neighbours that hold the words of `forms` and `says` does not. A place counts by its scope alone: the
 * names of a project are not known here, and a neighbour is only context. */
function clearForms(
  db: DatabaseSyncLike,
  tenantId: string,
  forms: readonly string[],
  places: readonly ForgottenPlace[],
  says = '',
): void {
  if (forms.length === 0) return;
  const scopes = new Set(places.map(({ scope }) => scope));
  // SHORTCUT: reads each row with neighbours once per removal; an index of their words if a store
  // holds more than some 100,000 of them.
  const rows = cachedStatement(db, BESIDE_ROWS).all(tenantId) as BesideRow[];
  const held = rows.filter(
    (row) =>
      (scopes.has('') || scopes.has(placeOf(row).scope)) &&
      besideParts(row.lead_in)?.some((content) => holdsGone(content, forms, says)),
  );
  clearRows(db, held);
}

/** Clears the neighbours that hold the words of rows a person removed. */
export function clearNeighbours(
  db: DatabaseSyncLike,
  tenantId: string,
  removed: readonly RemovedRow[],
  places: readonly ForgottenPlace[] = removed.map(placeOf),
): void {
  if (!keepsNeighbours(db)) return;
  clearForms(db, tenantId, [...new Set(removed.flatMap(deletedForms))], places);
}

// SAFETY: every read cast to this row selects all its keys; scripts/checks/check-row-casts.mjs proves it.
interface ReplacedRow {
  readonly content: string;
  readonly lead_in: string | null;
  readonly source: string;
  readonly tags_json: string;
  readonly scope: string | null;
  readonly says: string | null;
}

interface PlacedText {
  readonly content: string;
  readonly scope: string;
}

/** For each text, whether it holds what a replaced row of its scope said and the new text does not. A
 * row that a decision or another object replaced has the tag and no link to the new text. */
export function holdReplaced(
  db: DatabaseSyncLike,
  tenantId: string,
  texts: readonly PlacedText[],
): boolean[] {
  // SHORTCUT: reads each replaced row once per capture with neighbours; an index of their words if a
  // store holds more than some 10,000 of them.
  const rows = cachedStatement(
    db,
    `SELECT old.content, old.lead_in, old.source, old.tags_json, old.scope, new.content AS says
     FROM memories old LEFT JOIN memories new ON new.id = old.superseded_by
     WHERE old.tenant_id = ? AND (old.superseded_by IS NOT NULL OR
       (old.confidence = 'stale' AND instr(old.tags_json, '"${SUPERSEDED_TAG}"') > 0))`,
  ).all(tenantId) as ReplacedRow[];
  const out = texts.map(() => false);
  // The forms of a long note take far longer to make than this first look at it.
  const near = [...new Set(texts.flatMap((text) => wordRuns(text, [1, 2, 3])))];
  // A mask such as "[email]" stands in a neighbour and not in the old row.
  const isMasked = texts.some(({ content }) => /[[~]/.test(content));
  for (const { content, lead_in, source, tags_json, scope, says } of rows) {
    const old = { content, leadIn: lead_in, source, tags: parseJsonArray(tags_json), scope };
    if (!isMasked && !holdsForm(old, near)) continue;
    const forms = deletedForms(old);
    const place = placeOf(old).scope;
    texts.forEach((text, i) => {
      const isNear = place === '' || place === text.scope;
      if (!out[i] && isNear && holdsGone(text.content, forms, says ?? '')) out[i] = true;
    });
  }
  return out;
}

/** Clears the neighbours that hold what the row `id` said and the row `newId`, which replaces it, does
 * not. `says` is the new text when the store does not hold that row yet. */
export function clearReplacedNeighbours(
  db: DatabaseSyncLike,
  { tenantId, id, newId, says }: Replacement,
): void {
  if (!keepsNeighbours(db)) return;
  const rows = readEntriesByIds(db, [id, newId], tenantId);
  const old = rows.get(id);
  const text = says ?? rows.get(newId)?.content;
  if (!old || text === undefined) return;
  clearForms(db, tenantId, deletedForms(old), [placeOf(old)], text);
}
