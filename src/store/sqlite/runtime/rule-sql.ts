// The SQL twins of the model's rules in src/base: strength.ts, keep-rules.ts, recall scope
// (recall-scope.ts), and the bare and identity text of src/store/rules/copies.ts. Each is held
// equal to its JS half; tests/db/scope-admit-parity.test.ts holds the scope twin to it over seeded rows.
import { DAY_MS } from '../../../base/util/time.js';
import { hasZeroByte } from '../../../base/util/zero-byte.js';
import {
  EMOTIONAL_MULTIPLIERS,
  FALLBACK_HALF_LIFE_DAYS,
  applyLossAversionRatio,
  type StrengthModel,
} from '../../../base/memory/strength.js';
import { KEEP_PAIRS, type KeepPair } from '../../../base/memory/keep-rules.js';
import type { EmotionalValence } from '../../../base/memory/entry.js';
import {
  isPersonalScope,
  canReadScope,
  type StoreActor,
  PERSONAL_SCOPE_PREFIX,
  QUARANTINE_SCOPE_PREFIX,
  RECALL_DEFAULT_DENY_SCOPES,
  PUBLIC_CONNECTOR_SCOPE_PREFIXES,
  CONNECTOR_SOURCE_TAGS,
} from '../../../base/scope/recall-scope.js';
import { isLiveUserRule } from '../../../base/memory/rule-replaces.js';
import { placeholders, type SqlFragment } from '../../../db/sql.js';
import { liveIn, notSupersededIn, quarantinedIn } from '../../../db/sql-predicates.js';
import type { DatabaseSyncLike } from '../../../db/index.js';
import { cachedStatement } from '../../../db/statement-cache.js';
import { rewardFactorAt } from '../../../db/decay-key.js';
import { SPACE_CODES } from '../../rules/copies.js';
import { parseJsonArray } from './rows.js';

const UNIX_EPOCH_JULIAN_DAY = 2440587.5;

/** `bareText` over a column: every code point JavaScript's \s matches removed, as SPACE_CODES
 * lists them. */
export const bareTextSql = (column: string): string =>
  SPACE_CODES.reduce((sql, code) => `replace(${sql}, char(${code}), '')`, column);

const foldMark = (column: string): string => `replace(${column}, char(31), ' ')`;

/** `identityText` over `memories` columns, for bareTextSql to strip the spaces: no whitespace fold
 * here. A NULL or '' lead_in gives the content. */
export const IDENTITY_TEXT_SQL =
  `(CASE WHEN COALESCE(lead_in, '') = '' THEN content ` +
  `ELSE ${foldMark('content')} || char(31) || ${foldMark('lead_in')} END)`;

/** calculateRewardFactor as SQL over `memories` columns; strengthSql and the context-candidate
 * rank both build on it, so the slope has one source. */
export function rewardFactorSql(model: StrengthModel): string {
  return rewardFactorAt(model.rewardSlope);
}

/** calculateStrength's clock-basis formula under `model` as SQL over `memories` columns; keep in
 * step. An unparseable date scores NULL here and 0 in JS, so sums agree. `now` is bound, so the
 * text, and the statement cached for it, stay the same at every call. */
export function strengthSql(now: Date, model: StrengthModel): SqlFragment {
  return {
    sql: strengthSqlAt('?', model),
    params: model.decays ? [now.getTime() / DAY_MS + UNIX_EPOCH_JULIAN_DAY] : [],
  };
}

/** strengthSql with the current time as the Julian day `julianNow` names, for a statement that
 * binds by name. */
export function strengthSqlAt(julianNow: string, model: StrengthModel): string {
  const num = (n: number): string => (Number.isInteger(n) ? n.toFixed(1) : String(n));
  const pos = 'COALESCE(outcome_positive, 0)';
  const neg = 'COALESCE(outcome_negative, 0)';
  const wrong = `MIN(MAX(0, ${neg} - ${pos}), ${model.maxWrongHalvings})`;
  const halfLife = `(COALESCE(half_life_days, ${FALLBACK_HALF_LIFE_DAYS}) * ${rewardFactorSql(model)})`;
  const anchor = model.recallStrengthens ? 'last_retrieved' : 'created';
  const decay = model.decays
    ? `pow(${model.decayBase}, (${julianNow} - julianday(${anchor})) / ${halfLife})`
    : '1.0';
  const boost = model.recallStrengthens
    ? `(CASE WHEN ${wrong} > 0 THEN 1.0 ELSE 1.0 + ${model.retrievalBoostSlope} * ` +
      `log2(COALESCE(retrieval_count, 0) + 1) END)`
    : '1.0';
  const valences = /* SAFETY: a Record keyed by EmotionalValence */ Object.keys(
    EMOTIONAL_MULTIPLIERS,
  ) as EmotionalValence[];
  const emotion = `(CASE COALESCE(emotional_valence, 'neutral') ${valences
    .map(
      (v) =>
        `WHEN '${v}' THEN ${num(applyLossAversionRatio(v, EMOTIONAL_MULTIPLIERS[v], model.lossAversionRatio))}`,
    )
    .join(' ')} ELSE 1.0 END)`;
  const penalty = `pow(${model.decayBase}, ${wrong})`;
  return `(CASE WHEN pinned THEN ${penalty} WHEN ${halfLife} <= 0 THEN 0.0
    ELSE MIN(1.0, MAX(0.0, ${decay} * ${boost} * ${emotion})) * ${penalty} END)`;
}

/** The Julian day of the epoch milliseconds a statement binds as `msParam`, as strengthSqlAt
 * reads the time. */
export const julianDayOfMs = (msParam: string): string =>
  `(${msParam} / ${DAY_MS}.0 + ${UNIX_EPOCH_JULIAN_DAY})`;

// json_each matches the tag as a whole element; substr, not LIKE, keeps the prefix case-sensitive
// like startsWith.
const keepPairSql = (p: KeepPair): SqlFragment => ({
  sql:
    `(${notSupersededIn()} AND EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(tags_json) THEN ` +
    `tags_json ELSE '[]' END) WHERE value = ?) AND substr(source, 1, ${p.sourcePrefix.length}) = ?)`,
  params: [p.tag, p.sourcePrefix],
});
const KEEP_PAIR_SQL = KEEP_PAIRS.map(keepPairSql);

/** SQL twin of staysForReview over `memories` columns. */
export const STAYS_FOR_REVIEW_SQL = `(${quarantinedIn('')} AND ${notSupersededIn()})`;

// Pinned and kept rows stay (a superseded row is not kept: its successor carries the tag and
// source); raw rows leave only through archiveRawMemory. The SQL twin guards the DELETE itself.
export const AUTO_DELETABLE: SqlFragment = {
  sql:
    `pinned = 0 AND kind != 'raw' AND NOT ${STAYS_FOR_REVIEW_SQL}` +
    KEEP_PAIR_SQL.map((k) => ` AND NOT ${k.sql}`).join(''),
  params: KEEP_PAIR_SQL.flatMap((k) => k.params),
};

// A personal row, held for review or not. LIKE folds ASCII case as isPersonalScope's /i does.
export const notPersonalSql = (col: string): string =>
  `(${col}scope NOT LIKE '${PERSONAL_SCOPE_PREFIX}%' AND ` +
  `${col}scope NOT LIKE '${QUARANTINE_SCOPE_PREFIX}${PERSONAL_SCOPE_PREFIX}%')`;

export function scopeAdmitSql(
  col: '' | 'm.',
  ownScope?: string | null,
  grants?: readonly string[],
): SqlFragment {
  const marks = placeholders(RECALL_DEFAULT_DENY_SCOPES.length);
  // LIKE and json_each stop at a zero byte, so such a scope is hidden and such a grant opens nothing.
  const admitted =
    `${col}scope IS NULL OR (${col}scope NOT IN (${marks}) AND ${col}scope NOT LIKE '%:private:%' ` +
    `AND instr(${col}scope, char(0)) = 0 AND instr(${col}scope, char(0xFFFD)) = 0)`;
  const ownArm = ownScope == null ? '' : ` OR ${col}scope = ?`;
  const ownParams = ownScope == null ? [] : [ownScope];
  if (grants === undefined || grants.length === 0) {
    return { sql: `(${admitted}${ownArm})`, params: [...RECALL_DEFAULT_DENY_SCOPES, ...ownParams] };
  }
  const listed = `${col}scope IN (SELECT value FROM json_each(?))`;
  return {
    sql: `(${admitted}${ownArm} OR (${listed} AND ${notPersonalSql(col)}))`,
    params: [
      ...RECALL_DEFAULT_DENY_SCOPES,
      ...ownParams,
      JSON.stringify(grants.filter((grant) => !hasZeroByte(grant))),
    ],
  };
}

/** The rows a save into `scope` can repeat: the open ones and those of `scope`, a personal one as
 * its owner's, since no grant opens it. */
export function saveScopeSql(scope?: string | null): SqlFragment {
  if (isPersonalScope(scope)) return scopeAdmitSql('', scope);
  return scopeAdmitSql('', undefined, scope ? [scope] : undefined);
}

/** `origin_project IN (?, ...)` with one placeholder per name, the SQL twin of an origin filter;
 * an empty list matches nothing. */
export function originInSql(names: readonly string[], column = 'origin_project'): string {
  return names.length === 0 ? '0' : `${column} IN (${placeholders(names.length)})`;
}

/** The project filter of a recall: user-global rows, the project's own, and public connector rows,
 * which name no project. `substr` and `replace` rather than LIKE, so every database matches the case. */
export function recallProjectSql(names: readonly string[], col: '' | 'm.' = ''): SqlFragment {
  const open = PUBLIC_CONNECTOR_SCOPE_PREFIXES.map(
    (p) => `substr(${col}scope, 1, ${p.length}) = '${p}'`,
  );
  const marked = CONNECTOR_SOURCE_TAGS.map(
    (tag) => `replace(${col}tags_json, '"${tag}"', '') <> ${col}tags_json`,
  );
  const own = `${col}origin_project = '' OR ${originInSql(names, `${col}origin_project`)}`;
  const shared = `(${open.join(' OR ')}) AND (${marked.join(' OR ')})`;
  return {
    sql: `(${own} OR (${col}origin_project IS NULL AND ${shared}))`,
    params: [...names],
  };
}

// A tags column that is not a JSON array reads as no tags, as parseJsonArray reads it.
export const tagsOf = (column: string): string =>
  `CASE WHEN NOT json_valid(${column}) THEN '[]' WHEN json_type(${column}) = 'array' THEN ${column} ELSE '[]' END`;

/** SQL twin of ownScopeTouches: every row but another person's personal one, held or not. */
export function touchableScopeSql(col: '' | 'm.', ownScope?: string | null): SqlFragment {
  const notPersonal = `${col}scope IS NULL OR ${notPersonalSql(col)}`;
  if (ownScope == null) return { sql: `(${notPersonal})`, params: [] };
  const heldOwn =
    `${col}scope LIKE '${QUARANTINE_SCOPE_PREFIX}%' AND ` +
    `substr(${col}scope, ${QUARANTINE_SCOPE_PREFIX.length + 1}) = ?`;
  return {
    sql: `(${notPersonal} OR ${col}scope = ? OR (${heldOwn}))`,
    params: [ownScope, ownScope],
  };
}

/** Admits every scope, for a reader that sees the whole store, such as the CLI on its own
 * machine. */
export const EVERY_SCOPE: SqlFragment = Object.freeze({ sql: '1', params: [] });

/** SQL that passes a row whose `column` is null or in the list readableScopes made; one parameter. */
export const scopeReadable = (column: string): string =>
  `(${column} IS NULL OR ${column} IN (SELECT value FROM json_each(?)))`;

/** Asked in JS, so a count and a graph read hide what every other read hides. */
export function readableScopes(db: DatabaseSyncLike, tenantId: string, reader: StoreActor): string {
  // `+` keeps SQLite on the scope index, which holds the few rows that have a scope.
  const rows = cachedStatement(
    db,
    'SELECT DISTINCT scope FROM memories WHERE +tenant_id = ? AND scope IS NOT NULL',
  ).all(tenantId) as Array<{ scope: string }>;
  return JSON.stringify(rows.map((r) => r.scope).filter((scope) => canReadScope(reader, scope)));
}

// The `meta` rows of the pairs a small model sorted after a sleep.
export const PAIR_KEY = 'small_model_pair:';
// The first key past every pair key, as ';' follows ':'.
export const PAIR_END = 'small_model_pair;';

// CASE keeps json_extract off a value that is not JSON.
export const jsonField = (value: string, name: string): string =>
  `CASE WHEN json_valid(${value}) THEN json_extract(${value}, '$.${name}') END`;

const ruleColumns = (t: 'o' | 'n'): string =>
  ['id', 'pinned', 'source', 'tags_json', 'confidence', 'superseded_by', 'scope']
    .map((column) => `${t}.${column} AS ${t}_${column}`)
    .join(', ');

// Oldest replacement first, so a Map keeps the latest one of each older rule. SHORTCUT: each prompt reads
// every pair row, so the label is a plain text test; past 50,000 pairs, keep the replaced rules apart.
const REPLACED_SQL = `SELECT COALESCE(n.valid_from, n.created) AS at, o.tenant_id AS tenant,
       o.content AS content, o.origin_project AS project, ${ruleColumns('o')}, ${ruleColumns('n')}
  FROM meta p
 CROSS JOIN memories o ON o.id = ${jsonField('p.value', 'older')}
 CROSS JOIN memories n ON n.id = ${jsonField('p.value', 'newer')}
 WHERE p.key > '${PAIR_KEY}' AND p.key < '${PAIR_END}'
   AND instr(p.value, '"label":"REPLACED"') AND ${liveIn('o.')} AND ${liveIn('n.')}
   AND o.pinned = 1 AND n.pinned = 1
   AND o.tenant_id = n.tenant_id AND o.origin_project IS n.origin_project
 ORDER BY at`;

type ReplacedRow = Record<string, string | number | null>;

function isTypedRule(row: ReplacedRow, t: 'o' | 'n'): boolean {
  const text = (column: string): string => String(row[`${t}_${column}`]);
  const optional = (column: string): string | null =>
    row[`${t}_${column}`] === null ? null : text(column);
  return isLiveUserRule({
    pinned: row[`${t}_pinned`] === 1,
    source: text('source'),
    tags: parseJsonArray(text('tags_json')),
    confidence: text('confidence'),
    supersededBy: optional('superseded_by'),
    scope: optional('scope'),
  });
}

interface ReplacedRule {
  readonly id: string;
  readonly tenantId: string;
  readonly content: string;
  readonly originProject: string | null;
  /** When the person said the newer rule. It stops no rule said after that, so they can go back. */
  readonly at: string;
}

/** Each live typed rule that a newer typed rule replaced, by its id. */
export function replacedRules(db: DatabaseSyncLike): ReadonlyMap<string, ReplacedRule> {
  // SAFETY: the SQL names `at`, `tenant`, `content`, `project` and the columns isTypedRule reads.
  const rows = cachedStatement(db, REPLACED_SQL).all() as ReplacedRow[];
  const typed = rows.filter((row) => isTypedRule(row, 'o') && isTypedRule(row, 'n'));
  return new Map(
    typed.map((row) => {
      const id = String(row.o_id);
      const [tenantId, content, at] = [String(row.tenant), String(row.content), String(row.at)];
      const originProject = row.project === null ? null : String(row.project);
      return [id, { id, tenantId, content, originProject, at }];
    }),
  );
}
