import { chunked } from '../../../base/util/chunked.js';
import { DEFAULT_TENANT_ID, type TenantId } from '../../../base/util/tenant.js';
import { isFtsAvailable, isFtsInSync, type DatabaseSyncLike } from '../../../db/index.js';
import type { SqlFragment } from '../../../db/sql.js';
import { cachedStatement } from '../../../db/statement-cache.js';
import type { EntryFilter } from '../../../base/ports/store/reports.js';
import type { EntryTextKey } from '../../../base/ports/store/sharing.js';
import { bareText } from '../../rules/copies.js';
import { narrowingAnd } from '../entries/entry-filter.js';
import { ftsPhrase } from '../recall/fts-phrase.js';
import { bareTextSql, IDENTITY_TEXT_SQL } from '../runtime/rule-sql.js';
import { tenantAnd, TENANT_IS } from '../runtime/tenant.js';
import {
  duplicateHash,
  duplicateKey,
  identityText,
  joinAccents,
  LEAD_IN_MARK,
} from '../../../base/util/same-text.js';
import { markZeroBytes } from '../../../base/util/zero-byte.js';
import { DUPLICATE_HASH_INDEX_WHERE } from '../../../db/sql-predicates.js';

// Letters and digits in every Unicode table unicode61 has shipped (Latin, Greek, Cyrillic, Hebrew,
// Arabic, Devanagari, Thai, kana, CJK, Hangul whole or in parts), so a phrase holding one names at
// least one token.
const SURE_TOKEN_CHAR = new RegExp(
  '[0-9A-Za-zÀ-ÖØ-öø-ſΑ-ΡΣ-Ωα-ωА-яא-תء-غف-يअ-हก-ะぁ-んァ-ヶ一-龥가-힣\u1100-\u1112]',
);
const PHRASE_WORDS = 32;

/** The first words of `text`, which a row holding the text word for word holds in a row; null
 * when they might name no token, since an empty phrase matches no row. */
function openingPhrase(text: string): string | null {
  // The index holds the content first, then the lead-in, so the content part of the identity finds
  // a lead-in row. It keeps each accent as it was spelled, so the phrase does too.
  const opening = text.split(LEAD_IN_MARK)[0].trim().split(/\s+/).slice(0, PHRASE_WORDS).join(' ');
  return SURE_TOKEN_CHAR.test(opening) ? opening : null;
}

const IN_PHRASE_HITS = 'id IN (SELECT id FROM memories_fts WHERE memories_fts MATCH ?)';

/** The index query for `text`'s first words; null when the phrase might name no token. */
function holdingPhrase(text: string): string | null {
  const opening = openingPhrase(text);
  return opening === null ? null : `content : ${ftsPhrase(opening)}`;
}

/** The spellings a stored copy of `text` can have: as given, and with each accent in or beside its
 * letter. */
const spellings = (text: string): string[] => [text, joinAccents(text), text.normalize('NFD')];

const MAY_HOLD_COPY_SQL =
  `(${bareTextSql(IDENTITY_TEXT_SQL)} IN (SELECT value FROM json_each(?)) OR (source = 'consolidation' AND ` +
  `EXISTS (SELECT 1 FROM json_each(?) WHERE instr(${bareTextSql('content')}, value) > 0)))`;

// SAFETY: every read cast to this row selects all its keys; scripts/checks/check-row-casts.mjs proves it.
export type CopyDbRow = {
  id: string;
  tenant_id: string | null;
  content: string;
  lead_in: string | null;
  source: string;
  origin_project: string | null;
  pinned: number;
  tags_json: string | null;
  superseded_by: string | null;
  superseded_at: string | null;
  confidence: string;
  artifact_ref: string | null;
};

/** Which rows of the tenant a copy read looks at: `filter` adds predicates, each written ` AND
 * ...`. */
export interface CopyRead {
  readonly tenantId: TenantId;
  readonly filter: SqlFragment;
}

// A captured rule counts from when it was said, since its chat can be saved much later.
const COPY_COLUMNS =
  'id, tenant_id, content, lead_in, source, origin_project, pinned, tags_json, superseded_by, confidence, ' +
  'artifact_ref, ' +
  'CASE WHEN superseded_by IS NOT NULL THEN COALESCE(' +
  "(SELECT CASE n.source WHEN 'capture' THEN COALESCE(n.valid_from, n.created) ELSE n.created END " +
  'FROM memories n WHERE n.id = memories.superseded_by), memories.created) END AS superseded_at';

function copyChunk(
  db: DatabaseSyncLike,
  read: CopyRead,
  texts: readonly string[],
  phrases?: readonly string[],
): CopyDbRow[] {
  const tenant = tenantAnd(read.tenantId, phrases ? TENANT_IS : 'tenant_id = ?');
  const bares = JSON.stringify([...new Set(texts.map(bareText))]);
  return cachedStatement(
    db,
    `SELECT ${COPY_COLUMNS} FROM memories ` +
      `WHERE ${phrases ? IN_PHRASE_HITS : '1'}` +
      `${tenant.sql}${read.filter.sql} AND ${MAY_HOLD_COPY_SQL}`,
  ).all(
    ...(phrases ? [phrases.join(' OR ')] : []),
    ...tenant.params,
    ...read.filter.params,
    bares,
    bares,
  ) as CopyDbRow[];
}

/** The rows `read` admits that may hold one of `texts`, a superset of the copies heldTextKeys
 * finds: the texts the index can name first, a row once per chunk it matches. */
export function rowsHoldingTexts(
  db: DatabaseSyncLike,
  read: CopyRead,
  texts: readonly string[],
): CopyDbRow[] {
  const indexed = isFtsAvailable(db) && isFtsInSync(db);
  const phraseOf = new Map(
    [...new Set(texts.map(markZeroBytes).flatMap(spellings))].map((text) => [
      text,
      indexed ? holdingPhrase(text) : null,
    ]),
  );
  const named = [...phraseOf].filter((pair): pair is [string, string] => pair[1] !== null);
  const unnamed = [...phraseOf].filter(([, phrase]) => phrase === null).map(([text]) => text);
  const rows: CopyDbRow[] = [];
  for (const chunk of chunked(named)) {
    rows.push(
      ...copyChunk(
        db,
        read,
        chunk.map(([text]) => text),
        chunk.map(([, phrase]) => phrase),
      ),
    );
  }
  for (const chunk of chunked(unnamed)) rows.push(...copyChunk(db, read, chunk));
  return rows;
}

/** rowsHoldingTexts for a caller that needs one holder of each text: a phrase search walks the
 * index of the whole store per text, so only the texts no hash finds are searched for. */
export function anyRowHoldingEach(
  db: DatabaseSyncLike,
  read: CopyRead,
  texts: readonly string[],
): CopyDbRow[] {
  const tenant = tenantAnd(read.tenantId, TENANT_IS);
  const rows = chunked([...new Set(texts.map(duplicateHash))]).flatMap(
    (hashes) =>
      cachedStatement(
        db,
        `SELECT ${COPY_COLUMNS} FROM memories WHERE ${DUPLICATE_HASH_INDEX_WHERE} ` +
          `AND duplicate_hash IN (SELECT value FROM json_each(?))${tenant.sql}${read.filter.sql}`,
      ).all(JSON.stringify(hashes), ...tenant.params, ...read.filter.params) as CopyDbRow[],
  );
  const found = new Set(
    rows.map((row) => duplicateKey(identityText({ content: row.content, leadIn: row.lead_in }))),
  );
  const open = texts.filter((text) => !found.has(duplicateKey(text)));
  return [...rows, ...rowsHoldingTexts(db, read, open)];
}

/** Each row `read` admits that may hold one of `texts`, once. */
function distinctRowsHolding(
  db: DatabaseSyncLike,
  read: CopyRead,
  texts: readonly string[],
): CopyDbRow[] {
  return [...new Map(rowsHoldingTexts(db, read, texts).map((row) => [row.id, row])).values()];
}

/** The rows `filter` keeps that may hold one of `texts` word for word, spacing aside. Callers
 * check each again. */
export function listTextKeysHolding(
  db: DatabaseSyncLike,
  filter: EntryFilter,
  texts: readonly string[],
): EntryTextKey[] {
  const { tenantId, ...narrowing } = filter;
  return distinctRowsHolding(db, { tenantId, filter: narrowingAnd(narrowing) }, texts).map(
    (row) => ({
      id: row.id,
      tenantId: row.tenant_id ?? DEFAULT_TENANT_ID,
      content: row.content,
      leadIn: row.lead_in,
      source: row.source,
    }),
  );
}
