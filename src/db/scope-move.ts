// Moves the rows of one Slack channel between its private and its public scope, for a store step and
// for an import that has asked Slack.
import { CLOSED_SCOPE, isRestrictedScope, quarantineScopeFor } from '../base/scope/recall-scope.js';
import type { SlackClosure } from '../base/ports/store/diagnostics.js';
import { isQuarantineScope, QUARANTINE_SCOPE_PREFIX } from '../base/memory/liveness.js';
import { isJsonString, tryParseJson } from '../base/util/json.js';
import { markMirrorsDue } from './due-mirrors.js';
import { getMeta, META_KEY, raiseMinBinary, setMeta } from './meta.js';
import type { DatabaseSyncLike } from './sqlite.js';
import { cachedStatement } from './statement-cache.js';
import { tableExists } from './tables.js';

// An older binary writes each imported message under the public scope.
export const SLACK_SCOPE_MIN_BINARY = '3.21.0';
const UNSCOPED = quarantineScopeFor(null);

type SlackChannelOf = Pick<SlackClosure, 'tenantId' | 'channel'>;

// SAFETY: every read cast to this row selects all its keys; scripts/checks/check-row-casts.mjs proves it.
interface LinkedRow {
  readonly id: string;
  readonly faded: number;
  scope: string | null;
  readonly created: string | null;
  /** The JSON of the tags, on a Slack row only. */
  readonly tags: string | null;
  readonly message: number;
  readonly source: string | null;
  readonly parent: string | null;
  readonly next: string | null;
}

/** The rows of one tenant by id and by channel, and the ids that hold what was made from each. */
export interface SlackRows {
  readonly byId: ReadonlyMap<string, readonly LinkedRow[]>;
  readonly byChannel: ReadonlyMap<string, ReadonlySet<string>>;
  readonly up: ReadonlyMap<string, readonly string[]>;
  readonly below: ReadonlyMap<string, readonly LinkedRow[]>;
}

/** The Slack event keys that name a row, by the row's id. */
export type SlackLog = ReadonlyMap<string, readonly string[]>;

// A damaged faded row has no scope and no link to read.
const FADED = `(SELECT tenant_id, id, entry_json AS j FROM dormant_memories WHERE json_valid(entry_json))`;
const field = (name: string): string => `json_extract(j, '$.${name}')`;
const isSlack = (scope: string, tags: string): string =>
  `(${scope} LIKE 'slack:%' OR ${scope} LIKE '${QUARANTINE_SCOPE_PREFIX}slack:%' ` +
  `OR instr(${tags}, 'source:slack') > 0)`;

/** The tenants that hold a Slack row, faded ones too. */
export function slackTenants(db: DatabaseSyncLike): string[] {
  // SAFETY: the SELECT names one TEXT NOT NULL column.
  const rows = db
    .prepare(
      `SELECT tenant_id AS tenantId FROM memories WHERE ${isSlack('scope', 'tags_json')}
       UNION SELECT tenant_id FROM ${FADED} WHERE ${isSlack(field('scope'), field('tags'))}`,
    )
    .all() as { tenantId: string }[];
  return rows.map((row) => row.tenantId);
}

export function readSlackLog(db: DatabaseSyncLike): SlackLog {
  const byRow = new Map<string, string[]>();
  if (!tableExists(db, 'slack_event_log')) return byRow;
  // SAFETY: the SELECT names two TEXT columns, neither NULL here.
  const rows = db
    .prepare(
      `SELECT event_id AS eventId, memory_id AS id FROM slack_event_log WHERE memory_id IS NOT NULL`,
    )
    .all() as { eventId: string; id: string }[];
  for (const { eventId, id } of rows) addTo(byRow, id, eventId);
  return byRow;
}

function addTo<V>(map: Map<string, V[]>, key: string, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

function readRows(db: DatabaseSyncLike, tenantId: string): LinkedRow[] {
  const slackTags = (tags: string): string =>
    `CASE WHEN instr(${tags}, 'source:slack') > 0 THEN ${tags} END`;
  const isMessage = (kind: string, ref: string): string =>
    `(ifnull(${kind}, '') = 'raw' OR ifnull(${ref}, '') LIKE 'slack://%')`;
  return cachedStatement(
    db,
    `SELECT id, 0 AS faded, scope, created, ${slackTags('tags_json')} AS tags,
            ${isMessage('kind', 'artifact_ref')} AS message,
            extracted_from AS source, dag_parent_id AS parent, superseded_by AS next
     FROM memories WHERE tenant_id = ?
     UNION ALL
     SELECT id, 1, ${field('scope')}, ${field('created')}, ${slackTags(field('tags'))},
            ${isMessage(field('kind'), field('artifact_ref'))},
            ${field('extracted_from')}, ${field('dag_parent_id')}, ${field('superseded_by')}
     FROM ${FADED} WHERE tenant_id = ?`,
  ).all(tenantId, tenantId) as LinkedRow[];
}

/** The scope a row has, or gets back once its review is over. */
export function scopeBehind(scope: string | null): string | null {
  if (!isQuarantineScope(scope) || scope === null) return scope;
  return scope === UNSCOPED ? null : scope.slice(QUARANTINE_SCOPE_PREFIX.length);
}

function channelTags(json: string | null): string[] {
  // A damaged list names no channel; the scope of the row still can.
  const tags = json === null ? undefined : tryParseJson(json);
  if (!Array.isArray(tags)) return [];
  return tags.flatMap((tag) =>
    isJsonString(tag) && tag.startsWith('channel:') ? [tag.slice('channel:'.length)] : [],
  );
}

/** The channel an import key names: `backfill:<team>:<channel>:<ts>`, with the revision of an edit after it. */
const channelOfKey = (eventId: string): string | undefined =>
  eventId.startsWith('backfill:') ? eventId.split(':')[2] : undefined;

export function readSlackRows(db: DatabaseSyncLike, tenantId: string, log: SlackLog): SlackRows {
  const byId = new Map<string, LinkedRow[]>();
  const byChannel = new Map<string, Set<string>>();
  const up = new Map<string, string[]>();
  const below = new Map<string, LinkedRow[]>();
  const inChannel = (channel: string, id: string): void => {
    byChannel.set(channel, (byChannel.get(channel) ?? new Set()).add(id));
  };
  for (const row of readRows(db, tenantId)) {
    addTo(byId, row.id, row);
    const named = /^slack:(?:public|private):(.+)$/s.exec(scopeBehind(row.scope) ?? '')?.[1];
    for (const channel of [...channelTags(row.tags), ...(named ? [named] : [])]) {
      inChannel(channel, row.id);
    }
    if (row.source !== null) addTo(up, row.source, row.id);
    if (row.parent !== null) {
      addTo(up, row.id, row.parent);
      addTo(below, row.parent, row);
    }
    // What replaced a message can be a person's own note, so only a made row passes this on.
    if (row.next !== null && !row.message) addTo(up, row.id, row.next);
  }
  // A message that is gone still has rows made from it, and only the log knows its channel.
  for (const [id, eventIds] of log) {
    for (const eventId of eventIds) {
      const channel = channelOfKey(eventId);
      if (channel !== undefined && byChannel.has(channel)) inChannel(channel, id);
    }
  }
  return { byId, byChannel, up, below };
}

function closedScopeOf(scope: string | null, channel: string): string | null {
  if (scope === `slack:public:${channel}`) return `slack:private:${channel}`;
  return isRestrictedScope(scope) ? scope : CLOSED_SCOPE;
}

/** Sets the scope behind the review of each row, held or not, in both tables and in the review record. */
function writeScope(
  db: DatabaseSyncLike,
  tenantId: string,
  scope: string,
  rows: readonly LinkedRow[],
): void {
  for (const held of [false, true]) {
    const some = rows.filter((row) => isQuarantineScope(row.scope) === held);
    if (some.length === 0) continue;
    const to = held ? quarantineScopeFor(scope) : scope;
    const ids = JSON.stringify(some.map((row) => row.id));
    // The kind guard refuses any write to a row of an old kind, so such a row gets the kind it reads as.
    cachedStatement(
      db,
      `UPDATE memories SET scope = ?, summary_dirty = CASE WHEN ? THEN 0 ELSE summary_dirty END,
         kind = CASE WHEN kind IN ('raw', 'distilled', 'superseded', 'archived') THEN kind ELSE 'distilled' END
       WHERE tenant_id = ? AND id IN (SELECT value FROM json_each(?))`,
    ).run(to, Number(isRestrictedScope(scope)), tenantId, ids);
    cachedStatement(
      db,
      `UPDATE dormant_memories SET entry_json = json_set(entry_json, '$.scope', ?)
       WHERE tenant_id = ? AND id IN (SELECT value FROM json_each(?)) AND json_valid(entry_json)`,
    ).run(to, tenantId, ids);
    cachedStatement(
      db,
      `UPDATE memory_quarantine SET original_scope = ?
       WHERE tenant_id = ? AND memory_id IN (SELECT value FROM json_each(?))`,
    ).run(scope, tenantId, ids);
    for (const row of some) row.scope = to;
  }
}

function moveReviews(db: DatabaseSyncLike, tenantId: string, from: string, to: string): void {
  cachedStatement(
    db,
    `UPDATE memory_quarantine SET original_scope = ? WHERE tenant_id = ? AND original_scope = ?`,
  ).run(to, tenantId, from);
}

/** Takes the rows off their summary, so the next sleep gives them one under their own scope. */
function unlink(db: DatabaseSyncLike, tenantId: string, rows: readonly LinkedRow[]): void {
  if (rows.length === 0) return;
  const ids = JSON.stringify(rows.map((row) => row.id));
  cachedStatement(
    db,
    `UPDATE memories SET dag_parent_id = NULL,
       kind = CASE WHEN kind IN ('raw', 'distilled', 'superseded', 'archived') THEN kind ELSE 'distilled' END
     WHERE tenant_id = ? AND id IN (SELECT value FROM json_each(?))`,
  ).run(tenantId, ids);
  cachedStatement(
    db,
    `UPDATE dormant_memories SET entry_json = json_set(entry_json, '$.dag_parent_id', NULL)
     WHERE tenant_id = ? AND id IN (SELECT value FROM json_each(?)) AND json_valid(entry_json)`,
  ).run(tenantId, ids);
}

const liveIds = (rows: readonly LinkedRow[]): string[] =>
  rows.flatMap((row) => (row.faded ? [] : [row.id]));

/** Closes the channel's rows and each row that came from them; answers how many it moved. */
export function closeChannel(
  db: DatabaseSyncLike,
  { tenantId, channel }: SlackChannelOf,
  rows: SlackRows = readSlackRows(db, tenantId, readSlackLog(db)),
): number {
  const reached = new Set(rows.byChannel.get(channel));
  // A Set also visits what is added while it is read, so this walks to the top.
  for (const id of reached) for (const above of rows.up.get(id) ?? []) reached.add(above);

  const moves = new Map<string, LinkedRow[]>();
  for (const id of reached) {
    for (const row of rows.byId.get(id) ?? []) {
      const from = scopeBehind(row.scope);
      const to = closedScopeOf(from, channel);
      if (to !== null && to !== from) addTo(moves, to, row);
    }
  }
  moveReviews(db, tenantId, `slack:public:${channel}`, `slack:private:${channel}`);
  for (const [scope, moved] of moves) writeScope(db, tenantId, scope, moved);

  const moved = [...moves.values()].flat();
  const apart = moved.flatMap((parent) =>
    (rows.below.get(parent.id) ?? []).filter((row) => row.scope !== parent.scope),
  );
  unlink(db, tenantId, apart);
  markMirrorsDue(db, [...new Set(liveIds([...moved, ...apart]))]);
  raiseMinBinary(db, SLACK_SCOPE_MIN_BINARY);
  return moved.length;
}

/** Opens every row under the channel's private scope, made or not; rows under unknown:legacy stay closed. */
function openChannel(db: DatabaseSyncLike, { tenantId, channel }: SlackChannelOf): number {
  const from = `slack:private:${channel}`;
  const to = `slack:public:${channel}`;
  const rows = readRows(db, tenantId).filter((row) => scopeBehind(row.scope) === from);
  moveReviews(db, tenantId, from, to);
  writeScope(db, tenantId, to, rows);
  markMirrorsDue(db, liveIds(rows));
  return rows.length;
}

export function readSlackClosures(db: DatabaseSyncLike): readonly SlackClosure[] {
  // SAFETY: only this file and the step write the key, each from a list of SlackClosure.
  return JSON.parse(getMeta(db, META_KEY.slackClosedChannels, '[]')) as SlackClosure[];
}

export function saveSlackClosures(db: DatabaseSyncLike, closed: readonly SlackClosure[]): void {
  setMeta(db, META_KEY.slackClosedChannels, JSON.stringify(closed));
}

/** Gives the channel's rows the scope Slack names and takes the channel off the closed list; answers how
 * many rows moved. The caller holds the write lock. */
export function applyChannelType(
  db: DatabaseSyncLike,
  at: SlackChannelOf,
  isPublic: boolean,
): number {
  const moved = isPublic ? openChannel(db, at) : closeChannel(db, at);
  const closed = readSlackClosures(db);
  const left = closed.filter((c) => c.tenantId !== at.tenantId || c.channel !== at.channel);
  if (left.length < closed.length) saveSlackClosures(db, left);
  raiseMinBinary(db, SLACK_SCOPE_MIN_BINARY);
  return moved;
}
