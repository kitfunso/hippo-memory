import type { MemoryEntry } from '../../../base/memory/entry.js';
import { isFtsAvailable, type DatabaseSyncLike, type SqlValue } from '../../../db/index.js';
import { joinAccents } from '../../../base/util/same-text.js';
import {
  bothSpellings,
  cjkIndexTerms,
  partitionCjkTerms,
  tokenize,
} from '../../../base/util/tokenize.js';
import { recallScopeFilter, type RecallScopeFilter } from '../../../base/scope/recall-scope.js';
import { originInSql, recallProjectSql, scopeAdmitSql, tagsOf } from '../runtime/rule-sql.js';
import type { SqlFragment } from '../../../db/sql.js';
import {
  ftsTermParts,
  RAREST_TERM_COUNT,
  rarestFtsQuery,
  spreadCjkTerms,
} from '../../../base/rank/prompt-recall.js';
import { errorMessage, log, errorFields } from '../../../base/util/log.js';
import { topVectorMatches, type VectorIndex } from '../../../db/vector-match.js';
import {
  type MemoryRow,
  MEMORY_SELECT_COLUMNS,
  MEMORY_SEARCH_COLUMNS,
  rowToEntry,
} from '../runtime/rows.js';
import { DEFAULT_SEARCH_CANDIDATE_LIMIT } from '../../../base/rank/search-types.js';
import { cachedStatement } from '../../../db/statement-cache.js';
import { withTempTables } from '../../../db/connect.js';
import { withReadSnapshot } from '../../../db/busy.js';
import { escapeLike } from '../../../base/util/escape.js';
import { FILE_MARKS, FILE_ORIGIN_TAG, searchTagsSql } from '../../../base/util/trust-tags.js';
import {
  ftsAnyPhrase,
  keptPhraseRows,
  PHRASE_LIMITS,
  phrasesKeptOn,
  type RankedRowid,
  wordIndexTokens,
} from './fts-phrase.js';
import {
  ftsTopNarrowSkipped,
  ftsTopOutcome,
  ftsTopSkipped,
  noteFtsTop,
  noteFtsTopNarrow,
  type FtsTopCounts,
  type FtsTopOutcome,
} from './fts-top-skip.js';
import { placeholders } from '../../../db/sql.js';
import { notSupersededIn } from '../../../db/sql-predicates.js';
import type { OriginFilter } from '../../../base/ports/store/types.js';
import type { RecallSearchEntriesOptions } from '../../../base/ports/store/sharing.js';
import {
  VECTOR_CANDIDATE_LIMIT,
  type VectorCandidateSpec,
} from '../../../base/ports/store/vectors.js';
import { ALL_TENANTS, type TenantId } from '../../../base/util/tenant.js';
import { tenantAnd } from '../runtime/tenant.js';
import { LIKE_WINDOW_ROWS, LIKE_WINDOW_TERMS } from '../../rules/windows.js';
import { splitLikeTerms } from '../../rules/like-terms.js';
import { interleaveRows } from '../../../base/util/interleave.js';

function recallScopeClause(
  col: 'm.' | '',
  scopeFilter: RecallScopeFilter | undefined,
): SqlFragment {
  if (scopeFilter === undefined) return { sql: '', params: [] };
  if (scopeFilter.mode === 'exact') {
    return { sql: ` AND ${col}scope = ?`, params: [scopeFilter.value] };
  }
  const admit = scopeAdmitSql(
    col,
    scopeFilter.ownScope,
    scopeFilter.mode === 'default-deny' ? scopeFilter.grants : undefined,
  );
  if (scopeFilter.mode === 'default-deny') {
    return { sql: ` AND ${admit.sql}`, params: admit.params };
  }
  return {
    sql: ` AND (${admit.sql} OR ${col}scope = ?)`,
    params: [...admit.params, scopeFilter.value],
  };
}

// In SQL, not after the window cut, so other projects' matches cannot crowd the project's own rows
// out of the LIMIT.
function withProject(
  scope: SqlFragment,
  col: 'm.' | '',
  origin: OriginFilter | undefined,
  ownOnly = false,
): SqlFragment {
  if (origin === undefined) return scope;
  // A string is the shape published callers passed before a project could carry several names.
  const originProjects = [origin].flat();
  // A context read keeps to its project, so public rows take no place in its window.
  const own = `(${col}origin_project = '' OR ${originInSql(originProjects, `${col}origin_project`)})`;
  const filter = ownOnly
    ? { sql: own, params: originProjects }
    : recallProjectSql(originProjects, col);
  return { sql: `${scope.sql} AND ${filter.sql}`, params: [...scope.params, ...filter.params] };
}

// In SQL, not after the window cut, so excluded rows cannot fill the LIMIT that kept rows need.
function withoutTags(
  scope: SqlFragment,
  col: 'm.' | '',
  excludeTags: readonly string[],
): SqlFragment {
  if (excludeTags.length === 0) return scope;
  return {
    sql:
      `${scope.sql} AND NOT EXISTS (SELECT 1 FROM json_each(${tagsOf(`${col}tags_json`)}) ` +
      `WHERE value IN (${placeholders(excludeTags.length)}))`,
    params: [...scope.params, ...excludeTags],
  };
}

const FTS_QUERY_SYNTAX_RE = /fts5: syntax error|unterminated string/i;

/** SQL predicate fragments every candidate path appends, built once per load. */
interface SearchPredicates {
  tenantPredicate: string;
  tenantOnlyPredicate: string;
  tenantParams: SqlFragment['params'];
  archivedClauseAlias: string;
  archivedClauseTenantOnly: string;
  aliasScope: SqlFragment;
  plainScope: SqlFragment;
  scopeParams: SqlFragment['params'];
  currentAlias: string;
  currentNoAlias: string;
}

interface SearchRowsOptions {
  readonly scopeFilter?: RecallScopeFilter;
  readonly includeSuperseded?: boolean;
  readonly originProjects?: OriginFilter;
  /** Leaves public connector rows out. */
  readonly ownProjectOnly?: boolean;
  /** Rows with any of these tags are left out; internal, as the recall port has no such option. */
  readonly excludeTags?: readonly string[];
}

interface ListSearchRowsOptions {
  readonly query: string;
  readonly limit: number;
  readonly tenantId: TenantId;
  readonly options?: SearchRowsOptions;
}

function listSearchRows(
  db: DatabaseSyncLike,
  { query, limit, tenantId, options = {} }: ListSearchRowsOptions,
): MemoryRow[] {
  const p = searchPredicates(tenantId, options);

  const terms = Array.from(new Set(tokenize(query)));
  if (terms.length === 0) {
    // LIMIT here too, so every candidate path honours the caller's cap.
    return listAllCandidates(db, p, limit);
  }

  // The run's trigrams reach the trigram index, which the 2-letter tokens cannot.
  const { words, cjk } = partitionCjkTerms(terms);
  const rows = interleaveRows(
    words.length > 0 ? listWordCandidates(db, words, p, limit) : [],
    cjk.length > 0
      ? listLikeCandidates(
          db,
          bothSpellings([...cjk, ...cjkIndexTerms(joinAccents(query))]),
          p,
          limit,
        )
      : [],
    limit,
  );
  if (rows.length > 0) return rows;

  // LIMIT the full-store fallback too: RecallResult reports the scorer window, so an unbounded
  // fallback would misstate the candidate-pool size.
  return listAllCandidates(db, p, limit);
}

const NOT_ASCII = /[^\x20-\x7e]/;

/** One spelling of a word, with the tokens that the word index holds for it. */
interface IndexSpelling {
  readonly text: string;
  readonly tokens: readonly string[];
}

/** Each word's spellings, one for each way the word index holds it: a second phrase for the same
 * tokens would count the word twice in a row's rank. */
function indexSpellings(words: readonly string[]): Map<string, readonly IndexSpelling[]> {
  const texts = bothSpellings(words.filter((word) => NOT_ASCII.test(word)));
  const made = texts.length > 0 ? wordIndexTokens(texts) : [];
  const tokensOf = new Map(texts.map((text, i) => [text, made[i]]));
  return new Map(
    words.map((word) => {
      const held = new Map<string, IndexSpelling>();
      for (const text of bothSpellings([word])) {
        const tokens = tokensOf.get(text) ?? [text];
        const key = tokens.join(' ');
        if (!held.has(key)) held.set(key, { text, tokens });
      }
      return [word, [...held.values()]];
    }),
  );
}

const indexPhrases = (words: readonly string[]): string[] =>
  [...indexSpellings(words).values()].flatMap((held) => held.map(({ text }) => text));

/** FTS5 matches for `terms`, else their substring matches. */
function listWordCandidates(
  db: DatabaseSyncLike,
  terms: string[],
  p: SearchPredicates,
  limit: number,
): MemoryRow[] {
  if (isFtsAvailable(db)) {
    const rows = listFtsCandidates(db, indexPhrases(terms), p, limit);
    if (rows.length > 0) return rows;
  }
  return listLikeCandidates(db, bothSpellings(terms), p, limit);
}

function searchPredicates(tenantId: TenantId, options: SearchRowsOptions): SearchPredicates {
  const { scopeFilter, includeSuperseded = true, originProjects, excludeTags = [] } = options;
  const ownOnly = options.ownProjectOnly === true;
  // One tenant reads through the composite idx_memories_tenant_created.
  const one = tenantId !== ALL_TENANTS;
  const tenantPredicate = tenantAnd(tenantId, 'm.tenant_id = ?').sql;
  const tenantOnlyPredicate = one ? ` WHERE tenant_id = ?` : '';
  const tenantParams = tenantAnd(tenantId).params;

  // Defensive: kind='archived' is a transient sentinel inside archiveRawMemory's SAVEPOINT, so this
  // only guards against a dropped SAVEPOINT, a persisted 'archived' state, or direct-SQL writes.
  const archivedClauseAlias = ` AND m.kind != 'archived'`;
  // Tenant-only path: for every tenant `tenantOnlyPredicate` is '', so the archived clause switches
  // between ' AND' and ' WHERE' by caller context.
  const archivedClauseTenantOnly = one ? ` AND kind != 'archived'` : ` WHERE kind != 'archived'`;

  const aliasScope = withoutTags(
    withProject(recallScopeClause('m.', scopeFilter), 'm.', originProjects, ownOnly),
    'm.',
    excludeTags,
  );
  const plainScope = withoutTags(
    withProject(recallScopeClause('', scopeFilter), '', originProjects, ownOnly),
    '',
    excludeTags,
  );
  const scopeParams = aliasScope.params;

  const currentAlias = includeSuperseded ? '' : ` AND ${notSupersededIn('m.')}`;
  const currentNoAlias = includeSuperseded ? '' : ` AND ${notSupersededIn()}`;
  return {
    tenantPredicate,
    tenantOnlyPredicate,
    tenantParams,
    archivedClauseAlias,
    archivedClauseTenantOnly,
    aliasScope,
    plainScope,
    scopeParams,
    currentAlias,
    currentNoAlias,
  };
}

/** Every admitted row, oldest first; the no-terms path and the last-resort fallback share it. */
function listAllCandidates(db: DatabaseSyncLike, p: SearchPredicates, limit: number): MemoryRow[] {
  const sql =
    `SELECT ${MEMORY_SELECT_COLUMNS} FROM memories${p.tenantOnlyPredicate}${p.archivedClauseTenantOnly}` +
    `${p.plainScope.sql}${p.currentNoAlias} ORDER BY created ASC, id ASC LIMIT ?`;
  return cachedStatement(db, sql).all(...p.tenantParams, ...p.scopeParams, limit) as MemoryRow[];
}

const FTS_TOP_ROWS_PER_LIMIT = 3;
const NARROW_TOP_ROWS_PER_LIMIT = 1.5;

// SAFETY: queryFtsTopRows selects every key of this row.
interface FtsTopRow extends MemoryRow, FtsTopCounts {
  top_ord: number | null;
}

const byPickOrder = (a: FtsTopRow, b: FtsTopRow): number => (a.top_ord ?? 0) - (b.top_ord ?? 0);

/** FTS5 bm25 matches; empty when none match or FTS5 cannot run the query. */
function listFtsCandidates(
  db: DatabaseSyncLike,
  terms: string[],
  p: SearchPredicates,
  limit: number,
): MemoryRow[] {
  try {
    const ftsQuery = ftsAnyPhrase(terms);
    return (
      listFtsTopRows(db, terms, ftsQuery, p, limit) ?? listFtsRankedRows(db, ftsQuery, p, limit)
    );
  } catch (err) {
    // A query FTS5 cannot parse is expected input; anything else means the index itself is broken.
    const message = errorMessage(err);
    if (!FTS_QUERY_SYNTAX_RE.test(message)) {
      const failure = `FTS search failed, using the slower LIKE match: ${message}`;
      log.warnThenSample('fts-match-fallback', failure, errorFields(err));
    }
    return [];
  }
}

function ftsTopKey(p: SearchPredicates): string {
  return JSON.stringify([
    p.tenantPredicate,
    p.tenantParams,
    p.archivedClauseAlias,
    p.aliasScope,
    p.currentAlias,
  ]);
}

function listFtsTopRows(
  db: DatabaseSyncLike,
  terms: readonly string[],
  ftsQuery: string,
  p: SearchPredicates,
  limit: number,
): MemoryRow[] | null {
  const filterKey = ftsTopKey(p);
  const tieKey = JSON.stringify([ftsQuery, limit, filterKey]);
  if (ftsTopSkipped(db, filterKey, tieKey)) return null;
  const match = {
    terms,
    ftsQuery,
    phrasesKept: db.isTransaction === false && phrasesKeptOn(db),
    budget: { left: PHRASE_LIMITS.work },
  };
  const top = (topRows: number): TopAnswer | null =>
    topAnswer(ftsTopRowsOf(db, match, p, limit, topRows), topRows, limit);
  if (!ftsTopNarrowSkipped(db, filterKey)) {
    const narrow = top(Math.ceil(NARROW_TOP_ROWS_PER_LIMIT * limit));
    if (narrow === null) return null;
    noteFtsTopNarrow(db, filterKey, narrow.outcome);
    if (narrow.outcome === 'exact') {
      noteFtsTop(db, filterKey, tieKey, narrow.outcome);
      return narrow.rows;
    }
  }
  const wide = top(FTS_TOP_ROWS_PER_LIMIT * limit);
  if (wide === null) return null;
  noteFtsTop(db, filterKey, tieKey, wide.outcome);
  return wide.outcome === 'exact' ? wide.rows : null;
}

interface TopAnswer {
  readonly outcome: FtsTopOutcome;
  readonly rows: MemoryRow[];
}

function topAnswer(rows: FtsTopRow[], topRows: number, limit: number): TopAnswer | null {
  const first = rows[0];
  if (first === undefined) return null;
  const outcome = ftsTopOutcome(first, topRows, limit);
  if (outcome !== 'exact' || first.top_kept === 0) return { outcome, rows: [] };
  return { outcome, rows: rows.sort(byPickOrder).map(withoutTopColumns) };
}

interface TopSource {
  readonly sql: string;
  readonly params: readonly SqlValue[];
}

function matchedTop(ftsQuery: string, topRows: number): TopSource {
  return {
    sql: `SELECT f.id AS tid, s.r AS r FROM (
          SELECT rowid AS rid, bm25(memories_fts) AS r FROM memories_fts
          WHERE memories_fts MATCH ? ORDER BY r LIMIT ?
        ) s CROSS JOIN memories_fts f ON f.rowid = s.rid`,
    params: [ftsQuery, topRows],
  };
}

function keptTop(rows: readonly RankedRowid[]): TopSource {
  const ranked = rows.map((row) => [row.rowid, row.rank]);
  return {
    sql: `SELECT f.id AS tid, t.value ->> 1 AS r
        FROM json_each(?) t CROSS JOIN memories_fts f ON f.rowid = t.value ->> 0`,
    params: [JSON.stringify(ranked)],
  };
}

interface FtsMatch {
  readonly terms: readonly string[];
  readonly ftsQuery: string;
  readonly phrasesKept: boolean;
  readonly budget: { left: number };
}

function ftsTopRowsOf(
  db: DatabaseSyncLike,
  { terms, ftsQuery, phrasesKept, budget }: FtsMatch,
  p: SearchPredicates,
  limit: number,
  topRows: number,
): FtsTopRow[] {
  if (!phrasesKept) {
    return queryFtsTopRows(db, matchedTop(ftsQuery, topRows), p, limit, topRows);
  }
  return withReadSnapshot(db, () => {
    const kept = keptPhraseRows(db, terms, topRows, PHRASE_LIMITS, budget);
    return queryFtsTopRows(
      db,
      kept === null ? matchedTop(ftsQuery, topRows) : keptTop(kept),
      p,
      limit,
      topRows,
    );
  });
}

function queryFtsTopRows(
  db: DatabaseSyncLike,
  top: TopSource,
  p: SearchPredicates,
  limit: number,
  topRows: number,
): FtsTopRow[] {
  return cachedStatement(
    db,
    `
      WITH top AS MATERIALIZED (${top.sql}), n AS (SELECT count(*) AS cnt, max(r) AS rk FROM top),
      ranked AS MATERIALIZED (
        SELECT top.tid AS ranked_id, top.r AS ranked_rank, m.updated_at AS ranked_updated
        FROM top CROSS JOIN memories m ON m.id = top.tid
        WHERE 1=1${p.tenantPredicate}${p.archivedClauseAlias}${p.aliasScope.sql}${p.currentAlias}
      ), edge AS (
        SELECT ranked_rank AS edge_rank, ranked_updated AS edge_updated FROM ranked
        ORDER BY ranked_rank, ranked_updated DESC LIMIT 1 OFFSET ?
      ),
      picked AS MATERIALIZED (
        SELECT pick_id, pick_rank, pick_ord FROM (
          SELECT ranked_id AS pick_id, ranked_rank AS pick_rank,
            row_number() OVER (ORDER BY ranked_rank, ranked_updated DESC, m.content ASC, m.id ASC) AS pick_ord
          FROM ranked LEFT JOIN edge CROSS JOIN memories m ON m.id = ranked_id
          WHERE edge_rank IS NULL OR ranked_rank < edge_rank
            OR (ranked_rank = edge_rank AND ranked_updated >= edge_updated)
        ) WHERE pick_ord <= ?
      ), kept AS (SELECT count(*) AS cnt, max(pick_rank) AS last_rank FROM picked)
      SELECT ${MEMORY_SEARCH_COLUMNS}, picked.pick_ord AS top_ord,
        n.cnt AS top_count, n.rk AS top_worst, kept.cnt AS top_kept, kept.last_rank AS top_last
      FROM n JOIN kept
      LEFT JOIN picked ON (n.cnt < ? OR (kept.cnt = ? AND kept.last_rank < n.rk))
      LEFT JOIN memories m ON m.id = picked.pick_id
    `,
  ).all(
    ...top.params,
    ...p.tenantParams,
    ...p.scopeParams,
    limit - 1,
    limit,
    topRows,
    limit,
  ) as FtsTopRow[];
}

function withoutTopColumns(row: FtsTopRow): MemoryRow {
  const {
    top_ord: _ord,
    top_count: _count,
    top_worst: _worst,
    top_kept: _kept,
    top_last: _last,
    ...memory
  } = row;
  return memory;
}

function listFtsRankedRows(
  db: DatabaseSyncLike,
  ftsQuery: string,
  p: SearchPredicates,
  limit: number,
): MemoryRow[] {
  return cachedStatement(
    db,
    `
        SELECT ${MEMORY_SEARCH_COLUMNS}
        FROM memories m
        JOIN memories_fts f ON f.id = m.id
        WHERE memories_fts MATCH ?${p.tenantPredicate}${p.archivedClauseAlias}${p.aliasScope.sql}${p.currentAlias}
        ORDER BY bm25(memories_fts), m.updated_at DESC, m.content ASC, m.id ASC
        LIMIT ?
      `,
  ).all(ftsQuery, ...p.tenantParams, ...p.scopeParams, limit) as MemoryRow[];
}

/** Substring matches in content or tags: the trigram index answers each term of 3 or more
 * characters over every admitted row, and LIKE tests the rest over the newest admitted rows. */
function listLikeCandidates(
  db: DatabaseSyncLike,
  terms: string[],
  p: SearchPredicates,
  limit: number,
): MemoryRow[] {
  // A store without FTS5 has no trigram index at all.
  const { indexed, windowed } = splitLikeTerms(terms, isFtsAvailable(db));
  const arms = [
    ...(indexed.length > 0 ? [trigramArm(indexed, p)] : []),
    ...(windowed.length > 0 ? [windowArm(windowed, p, limit)] : []),
  ];
  try {
    return unionByRecency(db, arms, limit);
  } catch (err) {
    if (indexed.length === 0) throw err;
    log.warnThenSample(
      'trigram-match-fallback',
      `trigram search failed, using LIKE: ${errorMessage(err)}`,
      errorFields(err),
    );
    return unionByRecency(db, [windowArm(terms, p, limit)], limit);
  }
}

/** Matches through the trigram index, which leads the join, so only the matching rows are read. */
function trigramArm(terms: readonly string[], p: SearchPredicates): SqlFragment {
  // The index holds the marks of a file note too, so a term that is part of one needs a second look.
  const inMark = terms.some((term) => FILE_MARKS.some((mark) => mark.includes(term)));
  const words = `m.content || ' ' || COALESCE(m.lead_in, '') || ' ' || ${searchTagsSql('m.tags_json')}`;
  const ownWords = inMark
    ? ` AND (instr(m.tags_json, '"${FILE_ORIGIN_TAG}"') = 0 OR ` +
      `EXISTS (SELECT 1 FROM json_each(?) j WHERE instr(LOWER(${words}), j.value) > 0))`
    : '';
  return {
    sql:
      `SELECT ${MEMORY_SEARCH_COLUMNS}, m.updated_at FROM memories_trigram t CROSS JOIN memories m ` +
      `ON m.rowid = t.rowid WHERE memories_trigram MATCH ?` +
      `${p.tenantPredicate}${p.archivedClauseAlias}${p.aliasScope.sql}${p.currentAlias}${ownWords}`,
    params: [
      ftsAnyPhrase(terms),
      ...p.tenantParams,
      ...p.scopeParams,
      ...(inMark ? [JSON.stringify(terms)] : []),
    ],
  };
}

/** LIKE over the newest admitted rows: the bound is what keeps a short term from reading the
 * whole store. */
function windowArm(terms: readonly string[], p: SearchPredicates, limit: number): SqlFragment {
  // One JSON array, not an OR per term: a long CJK query has 1,000s of terms, past SQLite's
  // expression depth.
  const likes = JSON.stringify(
    terms.slice(0, LIKE_WINDOW_TERMS).map((term) => `%${escapeLike(term)}%`),
  );
  // idx_memories_tenant_created serves a tenant's newest rows; with no tenant only the table's own
  // order needs no sort.
  const newestFirst = p.tenantParams.length > 0 ? 'created DESC' : 'rowid DESC';
  // lead_in takes no LOWER: LIKE folds ASCII case itself, and a null lead-in must not reach a lower().
  return {
    sql:
      `SELECT * FROM (SELECT ${MEMORY_SELECT_COLUMNS}, updated_at ` +
      `FROM memories${p.tenantOnlyPredicate}${p.archivedClauseTenantOnly}${p.plainScope.sql}${p.currentNoAlias} ` +
      `ORDER BY ${newestFirst} LIMIT ?) WHERE EXISTS (SELECT 1 FROM json_each(?) j WHERE ` +
      `LOWER(content) LIKE j.value ESCAPE '\\' OR LOWER(${searchTagsSql('tags_json')}) LIKE j.value ESCAPE '\\' ` +
      `OR lead_in LIKE j.value ESCAPE '\\')`,
    params: [...p.tenantParams, ...p.scopeParams, Math.max(limit, LIKE_WINDOW_ROWS), likes],
  };
}

/** The arms' rows, each once, most recently updated first. */
function unionByRecency(
  db: DatabaseSyncLike,
  arms: readonly SqlFragment[],
  limit: number,
): MemoryRow[] {
  return cachedStatement(
    db,
    `SELECT ${MEMORY_SELECT_COLUMNS} FROM (${arms.map((arm) => arm.sql).join(' UNION ')}) ` +
      `ORDER BY updated_at DESC, created DESC, content ASC, id ASC LIMIT ?`,
  ).all(...arms.flatMap((arm) => arm.params), limit) as MemoryRow[];
}

/** Load likely search candidates: FTS5 when available, else LIKE, then full-store fallback. */
export function listSearchEntries(
  db: DatabaseSyncLike,
  query: string,
  limit: number = DEFAULT_SEARCH_CANDIDATE_LIMIT,
  tenantId: TenantId,
): MemoryEntry[] {
  return listSearchRows(db, { query, limit, tenantId }).map(rowToEntry);
}

/** Recall-mode loader: scope predicate in SQL so `unknown:legacy` cannot leak. Empty
 * `requestedScope` default-denies (admits `ownScope`); else exact match. SQL `NOT LIKE
 * '%:private:%'` runs before the LIMIT so private rows cannot starve admitted ones;
 * `passesScopeFilterForRecall` is the exact post-filter. */
export function listRecallEntries(
  db: DatabaseSyncLike,
  query: string,
  options: RecallSearchEntriesOptions,
): MemoryEntry[] {
  return listRecallEntriesWithout(db, query, options, []);
}

export function listRecallEntriesWithout(
  db: DatabaseSyncLike,
  query: string,
  options: RecallSearchEntriesOptions,
  excludeTags: readonly string[],
): MemoryEntry[] {
  const {
    limit = DEFAULT_SEARCH_CANDIDATE_LIMIT,
    tenantId,
    requestedScope,
    explicitScopeMode = 'exact',
    includeSuperseded = true,
    originProjects,
    ownScope,
    grants,
  } = options;
  const scopeFilter = recallScopeFilter(requestedScope, explicitScopeMode, ownScope, grants);
  return listSearchRows(db, {
    query,
    limit,
    tenantId,
    options: {
      scopeFilter,
      includeSuperseded,
      originProjects,
      excludeTags,
      ownProjectOnly: options.ownProjectOnly,
    },
  }).map(rowToEntry);
}

/** The rows nearest `queryVector` that pass `spec`, nearest first; `index` proposes them when it
 * can. */
export async function listVectorCandidateEntries(
  db: DatabaseSyncLike,
  queryVector: readonly number[],
  spec: VectorCandidateSpec,
  index?: VectorIndex,
): Promise<MemoryEntry[]> {
  const scope = withProject(recallScopeClause('m.', spec.scope), 'm.', spec.origin);
  const tenant = tenantAnd(spec.tenantId, 'm.tenant_id = ?');
  const current = spec.includeSuperseded ? '' : ` AND ${notSupersededIn('m.')}`;
  const params = [...tenant.params, ...scope.params];
  const matches = await topVectorMatches(db, {
    query: queryVector,
    k: spec.limit ?? VECTOR_CANDIDATE_LIMIT,
    where: `${tenant.sql} AND m.kind != 'archived'${scope.sql}${current}`,
    params,
    index,
  });
  return entriesInOrder(
    db,
    matches.map((m) => m.id),
  );
}

/** The rows of `ids` in that order; an id deleted since it was matched is skipped. */
export function entriesInOrder(db: DatabaseSyncLike, ids: readonly string[]): MemoryEntry[] {
  if (ids.length === 0) return [];
  const rows = cachedStatement(
    db,
    `SELECT ${MEMORY_SELECT_COLUMNS} FROM memories WHERE id IN (SELECT value FROM json_each(?))`,
  ).all(JSON.stringify(ids)) as MemoryRow[];
  const byId = new Map(rows.map((r) => [r.id, rowToEntry(r)]));
  return ids.flatMap((id) => byId.get(id) ?? []);
}

// The vocabulary views are temp tables, so they live and die with their connection.
const vocabReady = new WeakSet<DatabaseSyncLike>();

function ensureRarestVocab(db: DatabaseSyncLike): void {
  if (vocabReady.has(db)) return;
  withTempTables(db, () => {
    db.exec(
      `CREATE VIRTUAL TABLE IF NOT EXISTS temp.z1_rarest_vocab USING fts5vocab(main, 'memories_fts', 'row')`,
    );
    db.exec(
      `CREATE VIRTUAL TABLE IF NOT EXISTS temp.z1_trigram_vocab USING fts5vocab(main, 'memories_trigram', 'row')`,
    );
  });
  vocabReady.add(db);
}

/** Rarest-K prompt terms for this connection's FTS indexes, as a space-joined query string: words
 * count in the word index, CJK terms in the trigram index. Without FTS, the first 32 terms. */
export function pickRarestFtsQuery(
  db: DatabaseSyncLike,
  terms: readonly string[],
  maxTerms = RAREST_TERM_COUNT,
): string {
  // The LIKE path has no bm25 ranking to bound, so it keeps the pre-rarest 32-term query.
  if (!isFtsAvailable(db)) return spreadCjkTerms(terms, 32).join(' ');
  ensureRarestVocab(db);
  const { words, cjk } = partitionCjkTerms(terms);
  const wordCounts = wordDocCounts(db, words);
  const cjkCounts = trigramDocCounts(db, cjk);
  return rarestFtsQuery(
    terms,
    (part) => wordCounts.get(part) ?? 0,
    maxTerms,
    (term) => cjkCounts.get(term) ?? 0,
  );
}

function wordDocCounts(db: DatabaseSyncLike, words: readonly string[]): Map<string, number> {
  const parts = Array.from(new Set(words.flatMap(ftsTermParts)));
  if (parts.length === 0) return new Map();
  const held = new Map(
    [...indexSpellings(parts)].map(([part, of]) => [part, of.map(({ tokens }) => tokens)]),
  );
  const vocab = Array.from(new Set([...held.values()].flat(2)));
  // One cached shape per term count: an IN list over a virtual table needs one mark per term to
  // keep its lookups.
  const rows = cachedStatement(
    db,
    `SELECT term, doc FROM temp.z1_rarest_vocab WHERE term IN (${placeholders(vocab.length)})`,
  ).all(...vocab) as Array<{ term: string; doc: number }>;
  return summedCounts(held, new Map(rows.map((r) => [r.term, r.doc])));
}

/** The count of each term over the forms in which an index holds it, each a list of tokens that
 * counts as its rarest one. */
function summedCounts(
  forms: ReadonlyMap<string, readonly (readonly string[])[]>,
  counts: ReadonlyMap<string, number>,
): Map<string, number> {
  const rarest = (tokens: readonly string[]): number =>
    tokens.length === 0 ? 0 : Math.min(...tokens.map((token) => counts.get(token) ?? 0));
  const sum = (of: readonly (readonly string[])[]): number =>
    of.reduce((total, tokens) => total + rarest(tokens), 0);
  return new Map([...forms].map(([term, of]) => [term, sum(of)]));
}

// What the trigram index can look up of a term: its first 3 letters.
const openingTrigram = (term: string): string => [...term].slice(0, 3).join('');

/** Rows holding each CJK term by the trigram index: a trigram's own count, and for a shorter run
 * the summed counts of the trigrams it opens, a rarity estimate, not an exact row count. */
function trigramDocCounts(db: DatabaseSyncLike, cjk: readonly string[]): Map<string, number> {
  // SHORTCUT: prefix seeks only, as a suffix count scans the whole vocabulary; a 0 keeps a short run.
  if (cjk.length === 0) return new Map();
  const forms = new Map(
    cjk.map((term) => {
      const starts = new Set([term, openingTrigram(term.normalize('NFD'))]);
      return [term, [...starts].map((start) => [start])];
    }),
  );
  // CROSS JOIN keeps the term list outside, so each term is one range seek into the vocabulary.
  const rows = cachedStatement(
    db,
    `SELECT j.value AS term, SUM(v.doc) AS doc FROM json_each(?) j CROSS JOIN temp.z1_trigram_vocab v ` +
      `ON v.term >= j.value AND v.term < j.value || char(1114111) GROUP BY j.value`,
  ).all(JSON.stringify([...new Set([...forms.values()].flat(2))])) as Array<{
    term: string;
    doc: number;
  }>;
  return summedCounts(forms, new Map(rows.map((r) => [r.term, r.doc])));
}
