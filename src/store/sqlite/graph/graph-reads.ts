// hippo.db's GraphReads group: one read snapshot around the CLI's graph walks, and the rows a view
// or a traversal reads on the handle that snapshot runs on.
import { DEFAULT_LIST_LIMIT } from '../../../base/util/limits.js';
import { withReadSnapshot, type DatabaseSyncLike } from '../../../db/index.js';
import { assertTenantId } from '../../../base/scope/tenant-id.js';
import {
  type EntityRow,
  type RelationRow,
  rowToEntity,
  rowToRelation,
  ENTITY_COLS,
  RELATION_COLS,
} from './graph-rows.js';
import { GRAPH_ID_BATCH, type Entity, type Relation } from '../../../base/ports/store/graph.js';
import { chunked } from '../../../base/util/chunked.js';
import type {
  GraphRows,
  GraphReads,
  GraphViewQuery,
  GraphWalkQuery,
} from '../../../base/ports/store.js';
import type { StoreActor } from '../../../base/scope/recall-scope.js';
import { readableScopes, scopeReadable } from '../runtime/rule-sql.js';
import type { OnHandle } from '../runtime/open.js';
import { bound, type Bodies } from '../runtime/bound.js';
import { cachedStatement } from '../../../db/statement-cache.js';
import { graphDeltaOn } from './graph-delta.js';

const DEFAULT_GRAPH_PAGE_SIZE = DEFAULT_LIST_LIMIT;
const DEFAULT_GRAPH_SCAN_LIMIT = 1000;

/** What a view adds to a WHERE over `entities` or `relations` so only rows that show are read. */
interface Showing {
  readonly sql: string;
  readonly params: readonly string[];
}

const EVERY_ROW: Showing = { sql: '', params: [] };

interface ViewShowing {
  readonly entities: Showing;
  readonly relations: Showing;
}

// A row with no memory shows only through its source object, and a missing memory fails closed.
const rowShows = (table: string): string =>
  `CASE WHEN ${table}.memory_id IS NULL THEN ${table}.source_object_id IS NOT NULL ELSE EXISTS (
    SELECT 1 FROM memories m WHERE m.id = ${table}.memory_id AND m.tenant_id = ${table}.tenant_id
      AND ${scopeReadable('m.scope')}) END`;

const endShows = (column: string): string =>
  `EXISTS (SELECT 1 FROM entities e WHERE e.id = relations.${column} AND ${rowShows('e')})`;

const ENTITY_SHOWS = ` AND ${rowShows('entities')}`;
const RELATION_SHOWS =
  ` AND ${rowShows('relations')} AND ${endShows('from_entity_id')}` +
  ` AND ${endShows('to_entity_id')}`;

function showingTo(
  db: DatabaseSyncLike,
  tenantId: string,
  reader: StoreActor | undefined,
): ViewShowing {
  if (reader === undefined) return { entities: EVERY_ROW, relations: EVERY_ROW };
  const list = readableScopes(db, tenantId, reader);
  return {
    entities: { sql: ENTITY_SHOWS, params: [list] },
    relations: { sql: RELATION_SHOWS, params: [list, list, list] },
  };
}

/** Entities with an exact `name`, bounded by `limit` in SQL with a deterministic order, so
 * graph-view focus finds `--entity NAME` directly without materializing every same-name row. */
function listEntitiesByName(
  db: DatabaseSyncLike,
  tenantId: string,
  name: string,
  opts: { limit?: number; showing?: Showing } = {},
): Entity[] {
  assertTenantId('listEntitiesByName', tenantId);
  const limit = opts.limit ?? DEFAULT_GRAPH_PAGE_SIZE;
  if (!Number.isInteger(limit) || limit < 0) {
    throw new Error(`listEntitiesByName: limit must be a non-negative integer; got ${limit}`);
  }
  const { sql, params } = opts.showing ?? EVERY_ROW;
  const rows = cachedStatement(
    db,
    `
    SELECT ${ENTITY_COLS} FROM entities WHERE tenant_id = ? AND name = ?${sql}
    ORDER BY id ASC LIMIT ?
  `,
  ).all(tenantId, name, ...params, limit) as EntityRow[];
  return rows.map(rowToEntity);
}

/** The tenant's newest `limit` entities that show. */
function listEntities(
  db: DatabaseSyncLike,
  tenantId: string,
  limit: number,
  { sql, params }: Showing,
): Entity[] {
  assertTenantId('listEntities', tenantId);
  const rows = cachedStatement(
    db,
    `SELECT ${ENTITY_COLS} FROM entities WHERE tenant_id = ?${sql} ORDER BY created_at DESC, id DESC LIMIT ?`,
  ).all(tenantId, ...params, limit) as EntityRow[];
  return rows.map(rowToEntity);
}

/** The tenant's newest `limit` relations that show. */
function listRelations(
  db: DatabaseSyncLike,
  tenantId: string,
  limit: number,
  { sql, params }: Showing,
): Relation[] {
  assertTenantId('listRelations', tenantId);
  const rows = cachedStatement(
    db,
    `SELECT ${RELATION_COLS} FROM relations WHERE tenant_id = ?${sql} ORDER BY created_at DESC, id DESC LIMIT ?`,
  ).all(tenantId, ...params, limit) as RelationRow[];
  return rows.map(rowToRelation);
}

/** Load entities by primary id (the BFS-reached rows whose `memory_id` maps back to a recall
 * result). Tenant-scoped, read-only. */
function readEntitiesByIds(
  db: DatabaseSyncLike,
  tenantId: string,
  ids: readonly number[],
): Entity[] {
  assertTenantId('readEntitiesByIds', tenantId);
  if (ids.length === 0) return [];
  const out: Entity[] = [];
  for (const slice of chunked(ids, GRAPH_ID_BATCH)) {
    const rows = cachedStatement(
      db,
      `
      SELECT ${ENTITY_COLS} FROM entities
      WHERE tenant_id = ? AND id IN (SELECT value FROM json_each(?))
    `,
    ).all(tenantId, JSON.stringify(slice)) as EntityRow[];
    out.push(...rows.map(rowToEntity));
  }
  return out;
}

function neighborRowsOf(
  db: DatabaseSyncLike,
  tenantId: string,
  slice: readonly number[],
  limit: number,
  { sql, params }: Showing,
): RelationRow[] {
  const ids = JSON.stringify(slice);
  return cachedStatement(
    db,
    `
      SELECT ${RELATION_COLS} FROM relations
      WHERE tenant_id = ?
        AND (from_entity_id IN (SELECT value FROM json_each(?))
          OR to_entity_id IN (SELECT value FROM json_each(?)))${sql}
      ORDER BY created_at DESC, id DESC
      LIMIT ?
    `,
  ).all(tenantId, ids, ids, ...params, limit) as RelationRow[];
}

function newestFirst(a: RelationRow, b: RelationRow): number {
  if (a.created_at !== b.created_at) return a.created_at < b.created_at ? 1 : -1;
  return b.id - a.id;
}

/** All relations touching ANY of `entityIds` in EITHER direction: the per-hop neighbor query for
 * multi-hop traversal, one query for the whole frontier (no N+1). `limit` caps the rows of the
 * whole call, not of each id chunk, and must be a non-negative integer (raw `LIMIT ?` rejects a
 * fraction). */
function listNeighborRelations(
  db: DatabaseSyncLike,
  tenantId: string,
  entityIds: readonly number[],
  opts: { limit?: number; showing?: Showing } = {},
): Relation[] {
  assertTenantId('listNeighborRelations', tenantId);
  if (entityIds.length === 0) return [];
  const limit = opts.limit ?? DEFAULT_GRAPH_SCAN_LIMIT;
  if (!Number.isInteger(limit) || limit < 0) {
    throw new Error(`listNeighborRelations: limit must be a non-negative integer; got ${limit}`);
  }
  const byId = new Map<number, RelationRow>();
  for (const slice of chunked(entityIds, GRAPH_ID_BATCH)) {
    const rows = neighborRowsOf(db, tenantId, slice, limit, opts.showing ?? EVERY_ROW);
    for (const r of rows) byId.set(r.id, r);
  }
  const merged = Array.from(byId.values());
  // Each chunk's own LIMIT keeps its newest rows, so the newest `limit` of the union are all in
  // `merged`.
  if (merged.length > limit) merged.sort(newestFirst).length = limit;
  return merged.map(rowToRelation);
}

/** Relations with BOTH endpoints in `entityIds` (edges AMONG the set), for the graph-view focus
 * subgraph; `LIMIT` caps only intra-union edges, so no out-of-union row evicts a valid one. The
 * caller bounds `entityIds` (<= view limit), so a single query is safe. */
function listRelationsAmong(
  db: DatabaseSyncLike,
  tenantId: string,
  entityIds: number[],
  opts: { limit?: number; showing?: Showing } = {},
): Relation[] {
  assertTenantId('listRelationsAmong', tenantId);
  if (entityIds.length === 0) return [];
  const limit = opts.limit ?? DEFAULT_GRAPH_SCAN_LIMIT;
  if (!Number.isInteger(limit) || limit < 0) {
    throw new Error(`listRelationsAmong: limit must be a non-negative integer; got ${limit}`);
  }
  const ids = JSON.stringify(entityIds);
  const { sql, params } = opts.showing ?? EVERY_ROW;
  const rows = cachedStatement(
    db,
    `
    SELECT ${RELATION_COLS} FROM relations
    WHERE tenant_id = ? AND from_entity_id IN (SELECT value FROM json_each(?))
      AND to_entity_id IN (SELECT value FROM json_each(?))${sql}
    ORDER BY created_at DESC, id DESC
    LIMIT ?
  `,
  ).all(tenantId, ids, ids, ...params, limit) as RelationRow[];
  return rows.map(rowToRelation);
}

/** Map consolidated source memory ids to their graph entities: the SEED step of multi-hop
 * recall. Tenant-scoped, read-only; chunks the IN-list under the SQLite variable cap. */
function listEntitiesByMemoryId(
  db: DatabaseSyncLike,
  tenantId: string,
  memoryIds: readonly string[],
): Entity[] {
  assertTenantId('listEntitiesByMemoryId', tenantId);
  if (memoryIds.length === 0) return [];
  const out: Entity[] = [];
  for (const slice of chunked(memoryIds, GRAPH_ID_BATCH)) {
    // id ASC so chunk-local scan order never decides ties (id is an autoincrement PK).
    const rows = cachedStatement(
      db,
      `
      SELECT ${ENTITY_COLS} FROM entities
      WHERE tenant_id = ? AND memory_id IN (SELECT value FROM json_each(?))
      ORDER BY id ASC
    `,
    ).all(tenantId, JSON.stringify(slice)) as EntityRow[];
    out.push(...rows.map(rowToEntity));
  }
  return out;
}

/** `db` is the handle the caller's snapshot is open on, which every read here must use. */
interface GraphSource {
  readonly db: DatabaseSyncLike;
  readonly tenantId: string;
  readonly showing: ViewShowing;
}

function wholeGraphRows({ db, tenantId, showing }: GraphSource, limit: number): GraphRows {
  const entities = listEntities(db, tenantId, limit, showing.entities);
  const relations = listRelations(db, tenantId, limit, showing.relations);
  return { entities, relations, truncated: entities.length >= limit || relations.length >= limit };
}

/** The named entities with their 1-hop neighbors and the edges among that union; empty when the
 * caller may read none of the named ones, so a neighbor never tells that the name exists. */
function focusRows({ db, tenantId, showing }: GraphSource, name: string, limit: number): GraphRows {
  // The name is queried directly, so it is found on a graph larger than `limit`; one name can map
  // to many entities, so the matches are capped.
  const named = listEntitiesByName(db, tenantId, name, { limit, showing: showing.entities });
  if (named.length === 0) return { entities: [], relations: [], truncated: false };
  const focusIds = named.map((e) => e.id);
  const edges = { limit, showing: showing.relations };
  const hop = listNeighborRelations(db, tenantId, focusIds, edges);
  const union = new Set<number>(focusIds);
  let neighborsCapped = false;
  for (const r of hop) {
    if (union.size >= limit) {
      neighborsCapped = true; // node cap filled before all neighbors were added
      break;
    }
    union.add(r.fromEntityId);
    union.add(r.toEntityId);
  }
  const unionIds = [...union].slice(0, limit);
  const entities = readEntitiesByIds(db, tenantId, unionIds);
  // Both endpoints in the set: neighbor-to-neighbor edges are included, and the LIMIT never drops
  // one for an out-of-union row.
  const relations = listRelationsAmong(db, tenantId, unionIds, edges);
  const truncated =
    named.length >= limit ||
    hop.length >= limit || // neighbor scan capped -> a 1-hop neighbor may be omitted
    neighborsCapped || // node cap filled before all neighbors were consumed
    union.size > unionIds.length ||
    relations.length >= limit;
  return { entities, relations, truncated };
}

/** What `GraphReads.graphRows` answers, read on `db`: the caller opens the one snapshot that
 * keeps entity ids and relation ids from two different rebuilds apart. */
function viewRows(
  db: DatabaseSyncLike,
  tenantId: string,
  { entity, limit, reader }: GraphViewQuery,
): GraphRows {
  return withReadSnapshot(db, () => {
    const source = { db, tenantId, showing: showingTo(db, tenantId, reader) };
    return entity === undefined ? wholeGraphRows(source, limit) : focusRows(source, entity, limit);
  });
}

function walkRows(db: DatabaseSyncLike, tenantId: string, query: GraphWalkQuery): GraphRows {
  const only = (entities: Entity[], relations: Relation[] = []): GraphRows => ({
    entities,
    relations,
    truncated: false,
  });
  if (query.by === 'memory') return only(listEntitiesByMemoryId(db, tenantId, query.ids));
  if (query.by === 'entity') return only(readEntitiesByIds(db, tenantId, query.ids));
  return only([], listNeighborRelations(db, tenantId, query.ids, { limit: query.limit }));
}

const graphReadsBodies: Bodies<GraphReads> = {
  graphRows: (db, tenantId, query) =>
    'by' in query ? walkRows(db, tenantId, query) : viewRows(db, tenantId, query),
  graphDelta: graphDeltaOn,
};

export function sqliteGraphReads(on: OnHandle): GraphReads {
  return bound(on, graphReadsBodies);
}
