import type { DatabaseSyncLike, SqlValue } from '../../../db/index.js';
import { withReadSnapshot } from '../../../db/busy.js';
import { cachedStatement } from '../../../db/statement-cache.js';
import { kindIn } from '../../../db/sql-predicates.js';
import { USER_RULE_TAG } from '../../../base/memory/entry.js';
import { RATED_OUTCOMES, failureHash } from '../../../base/records/failure-repeats.js';
import {
  LESSON_ORIGINS,
  type LessonListed,
  type LessonOrigin,
  type LessonQuery,
  type LessonRead,
  type LessonTally,
} from '../../../base/ports/store/dashboard-reads.js';
import { DAY_MS } from '../../../base/util/time.js';
import type { StoreModel } from '../runtime/open.js';
import { KINDS } from '../../rules/object-rows.js';
import { tagsOf } from '../runtime/rule-sql.js';
import { isSqlText } from './dashboard-functions.js';
import { PLAIN_CREATED, rankBy, rowsByIds } from './dashboard-lists.js';
import { shownIn } from './dashboard-sql.js';

const USER_TAGGED = tagsOf('m.tags_json');
const FROM_USER = `EXISTS (SELECT 1 FROM json_each(${USER_TAGGED}) WHERE value = '${USER_RULE_TAG}')`;

// A brief stays 'auto': `hippo brief refresh` writes one with no words from the user.
const SAVED_SOURCES = ['cli', 'cli-global', 'prediction', ...Object.keys(KINDS)]
  .filter((source) => source !== 'project_brief')
  .map((source) => `'${source}'`)
  .join(', ');

const ORIGIN =
  `CASE WHEN m.source LIKE 'shared:%' THEN 'teammate' ` +
  `WHEN m.source = 'capture' AND ${FROM_USER} THEN 'rule' ` +
  `WHEN m.source = 'tool-failure' THEN 'mistake' ` +
  `WHEN m.source IN (${SAVED_SOURCES}) OR m.source LIKE 'agent-memory:%' ` +
  `OR m.source LIKE 'claude-memory:%' OR m.source LIKE 'promoted:%' THEN 'written' ELSE 'auto' END`;

const PAGE_ORDER = `${rankBy('origin', LESSON_ORIGINS)}, times DESC, retrieval_count DESC, created_key DESC, id`;

const LESSONS_SQL = `
WITH rated AS MATERIALIZED (
  SELECT id, ts, session_id, sig_hash FROM failure_log
  WHERE tenant_id = :tenant AND session_id IS NOT NULL AND sig_hash IS NOT NULL
    AND outcome IN (SELECT value FROM json_each(:rated))),
firsts AS MATERIALIZED (
  SELECT sig_hash, MIN(id) AS first_id, session_id AS first_session FROM rated GROUP BY sig_hash),
lessons AS MATERIALIZED (
  SELECT m.id, m.retrieval_count, ${ORIGIN} AS origin,
    CASE WHEN ${PLAIN_CREATED('m.')} THEN m.created
         ELSE COALESCE(strftime('%Y-%m-%dT%H:%M:%fZ', m.created), :nowIso) END AS created_key,
    CASE WHEN m.source = 'tool-failure' THEN hippo_failure_hash(m.content) END AS sig
  FROM memories m
  WHERE m.tenant_id = :tenant AND ${shownIn('m.')} AND ${kindIn('m.')} = 'distilled'
    AND m.created >= :sinceDay),
scored AS (
  SELECT l.id, l.created_key, l.retrieval_count, l.origin, f.sig_hash IS NOT NULL AS linked,
    COUNT(r.id) AS times, COUNT(DISTINCT r.session_id) AS sessions
  FROM lessons l
  LEFT JOIN firsts f ON f.sig_hash = l.sig
  LEFT JOIN rated r ON r.sig_hash = l.sig AND r.ts >= l.created_key AND r.session_id <> f.first_session
  WHERE l.created_key >= :since
  GROUP BY l.id)
SELECT
  NOT EXISTS (SELECT 1 FROM memories m WHERE m.tenant_id = :tenant AND ${shownIn('m.')}) AS store_empty,
  (SELECT json_group_array(json_array(origin, n, linked, back)) FROM
     (SELECT origin, COUNT(*) n, SUM(linked) linked, SUM(times > 0) back FROM scored GROUP BY origin)) AS tally,
  (SELECT json_group_array(json_array(id, origin, times, sessions, linked, created_key)
      ORDER BY ${PAGE_ORDER}) FROM
     (SELECT * FROM scored WHERE origin IN (SELECT value FROM json_each(:origins))
      ORDER BY ${PAGE_ORDER}
      LIMIT :limit)) AS page`;

type TallyCell = [LessonOrigin, number, number, number];
type PageCell = [string, LessonOrigin, number, number, number, string];

function tallyRows(json: string): LessonTally[] {
  // SAFETY: the tally column is json_group_array of [origin, n, linked, back] arrays.
  const cells = JSON.parse(json) as TallyCell[];
  return cells.map(([origin, total, linked, cameBack]) => ({ origin, total, linked, cameBack }));
}

interface PageOptions {
  readonly tenantId: string;
  readonly nowMs: number;
  readonly rules: StoreModel;
  readonly cells: readonly PageCell[];
}

function pageRows(db: DatabaseSyncLike, { tenantId, nowMs, rules, cells }: PageOptions) {
  const byId = new Map(cells.map((cell) => [cell[0], cell]));
  const listed = rowsByIds(db, tenantId, [...byId.keys()], nowMs, rules);
  return listed.flatMap((row): LessonListed[] => {
    const cell = byId.get(row.id);
    if (cell === undefined) return [];
    const [, origin, times, sessions, linked, created] = cell;
    return [{ ...row, origin, created, linked: linked === 1, times, sessions }];
  });
}

function bindsOf(tenantId: string, query: LessonQuery, nowMs: number) {
  return {
    tenant: tenantId,
    rated: JSON.stringify(RATED_OUTCOMES),
    nowIso: new Date(nowMs).toISOString(),
    since: new Date(nowMs - query.days * DAY_MS).toISOString(),
    sinceDay: new Date(nowMs - (query.days + 1) * DAY_MS).toISOString().slice(0, 10),
    origins: JSON.stringify(query.origins),
    limit: query.limit,
  };
}

const hashing = new WeakSet<DatabaseSyncLike>();

function useLessonFunctions(db: DatabaseSyncLike): void {
  if (hashing.has(db)) return;
  db.function('hippo_failure_hash', { deterministic: true }, (content: SqlValue) =>
    isSqlText(content) ? failureHash(content) : null,
  );
  hashing.add(db);
}

export function lessons(
  db: DatabaseSyncLike,
  rules: StoreModel,
  tenantId: string,
  query: LessonQuery,
  nowMs: number,
): LessonRead {
  useLessonFunctions(db);
  return withReadSnapshot(db, () => {
    // SAFETY: the outer SELECT has no FROM, so it answers one row: the flag and two JSON columns.
    const read = cachedStatement(db, LESSONS_SQL).get(bindsOf(tenantId, query, nowMs)) as {
      store_empty: number;
      tally: string;
      page: string;
    };
    // SAFETY: the page column is json_group_array of [id, origin, times, sessions, linked, created_key].
    const cells = JSON.parse(read.page) as PageCell[];
    return {
      storeEmpty: read.store_empty === 1,
      tally: tallyRows(read.tally),
      rows: pageRows(db, { tenantId, nowMs, rules, cells }),
    };
  });
}
