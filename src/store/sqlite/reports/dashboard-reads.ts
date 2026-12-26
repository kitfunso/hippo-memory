// hippo.db's dashboard reads: aggregates, one sorted page and a capped scatter, scored by the
// dashboard's SQL functions, so the rows a read hands to JavaScript never grow with the tenant. The
// commit signal uses one held connection.
import * as fs from 'node:fs';
import {
  closeHippoDb,
  type DatabaseSyncLike,
  getHippoDbPath,
  type SqlValue,
} from '../../../db/index.js';
import { withReadSnapshot } from '../../../db/busy.js';
import { pragmaDataVersion } from '../../../db/meta.js';
import { cachedStatement } from '../../../db/statement-cache.js';
import { tableExists } from '../../../db/tables.js';
import type { Layer } from '../../../base/memory/entry.js';
import type { SqliteStoreOptions } from '../runtime/grant.js';
import type { HandleOpener, StoreFiles, StoreModel } from '../runtime/open.js';
import { layerIndex, LAYER_ORDER } from '../../../base/memory/memory-facts.js';
import {
  SCATTER_POINTS_MAX,
  type DashboardReads,
  type DashboardTotals,
  type ExcludedCounts,
  type LessonQuery,
  type LessonRead,
  type Origin,
  type ProjectTally,
  type Quad,
  type ScatterRows,
  type SearchTally,
} from '../../../base/ports/store/dashboard-reads.js';
import { openConflictsNaming } from '../review/conflicts.js';
import {
  FACT_COLUMNS,
  GRID_CELLS,
  textFilter,
  PROJECT_SLOTS,
  tallyOf,
  useDashboardFunctions,
} from './dashboard-functions.js';
import type { lessons } from './dashboard-lessons.js';
import { MemoryLists } from './dashboard-lists.js';
import { IN_PROJECT, LIVE, OPEN_PAIRS } from './dashboard-sql.js';
import {
  kindIn,
  quarantinedIn,
  supersededIn,
  supersededKindIn,
} from '../../../db/sql-predicates.js';
import { handlesOf, openStore } from '../runtime/handles.js';
import { answered, bound } from '../runtime/bound.js';

const EMBEDDED = 'EXISTS (SELECT 1 FROM memory_vectors v WHERE v.memory_id = memories.id)';
// First-seen order: the project whose first live row comes first by created, then id.
const SEEN = `MIN(created || char(1) || id) AS seen`;

const NO_LESSONS: LessonRead = { storeEmpty: true, tally: [], rows: [] };

const noneExcluded = (): ExcludedCounts => ({
  superseded: 0,
  archived: 0,
  quarantined: 0,
});

function excluded(db: DatabaseSyncLike, tenantId: string): ExcludedCounts {
  // SAFETY: `why` is one of the three CASE arms or NULL. The kind arm counts a `--kind superseded` row,
  // which hippo remember saves with no successor link.
  const counts = cachedStatement(
    db,
    `SELECT CASE WHEN ${quarantinedIn('')} THEN 'quarantined' ` +
      `WHEN ${supersededIn()} OR ${supersededKindIn('')} THEN 'superseded' ` +
      `WHEN ${kindIn('')} = 'archived' THEN 'archived' END AS why, COUNT(*) AS n ` +
      `FROM memories WHERE tenant_id = ? AND NOT (${LIVE}) GROUP BY why`,
  ).all(tenantId) as Array<{ why: keyof ExcludedCounts | null; n: number }>;
  const excluded = noneExcluded();
  for (const { why, n } of counts) if (why !== null) excluded[why] = Number(n);
  return excluded;
}

function projectTally(origin: Origin, tally: SqlValue, openConflicts: number): ProjectTally {
  const t = tallyOf(tally);
  const s = PROJECT_SLOTS;
  const quad = (at: number): Quad => [t[at], t[at + 1], t[at + 2], t[at + 3]];
  return {
    origin,
    live: t[s.live],
    bands: quad(s.bands),
    layers: quad(s.layers),
    pinned: t[s.pinned],
    embedded: t[s.embedded],
    weakNow: t[s.weak],
    openConflicts,
    lastRetrievedDays: Number.isFinite(t[s.last]) ? t[s.last] : null,
    maxAgeDays: t[s.maxAge],
    firstCreatedMs: Number.isFinite(t[s.first]) ? t[s.first] : null,
    createdDays: Array.from(t.subarray(s.days, s.daysEnd)),
  };
}

type TallyRow = { origin: Origin; tally: SqlValue };

function totals(db: DatabaseSyncLike, tenantId: string, nowMs: number): DashboardTotals {
  return withReadSnapshot(db, () => {
    // SAFETY: one row per origin_project, its tally a BLOB from hippo_project_tally.
    const rows = cachedStatement(
      db,
      `SELECT origin_project AS origin, ${SEEN}, hippo_project_tally(${FACT_COLUMNS}, ${EMBEDDED}, :now) AS tally ` +
        `FROM memories WHERE tenant_id = :tenant AND ${LIVE} GROUP BY origin_project ORDER BY seen`,
    ).all({ tenant: tenantId, now: nowMs }) as Array<TallyRow & { seen: string }>;
    // SAFETY: one row per origin a conflict touches, each conflict once per origin.
    const touched = cachedStatement(
      db,
      `WITH ${OPEN_PAIRS} SELECT origin, COUNT(*) AS n FROM ` +
        `(SELECT id, pa AS origin FROM open_pairs UNION SELECT id, pb FROM open_pairs) GROUP BY origin`,
    ).all({ tenant: tenantId }) as Array<{ origin: Origin; n: number }>;
    const conflictsOf = new Map(touched.map((row) => [row.origin, Number(row.n)]));
    // SAFETY: an aggregate with no GROUP BY always answers one row.
    const all = cachedStatement(db, `WITH ${OPEN_PAIRS} SELECT COUNT(*) AS n FROM open_pairs`).get({
      tenant: tenantId,
    }) as {
      n: number;
    };
    return {
      projects: rows.map((row) =>
        projectTally(row.origin, row.tally, conflictsOf.get(row.origin) ?? 0),
      ),
      excluded: excluded(db, tenantId),
      openConflicts: Number(all.n),
    };
  });
}

/** The named binds of one project's reads. */
interface ProjectBinds {
  readonly tenant: string;
  readonly origin: Origin;
  readonly now: number;
}

function scatterPoints(db: DatabaseSyncLike, binds: ProjectBinds, maxAgeDays: number): ScatterRows {
  // SAFETY: each column is named in the SELECT; layer holds a Layer value.
  const rows = cachedStatement(
    db,
    `SELECT id, layer, hippo_days(created, :now) AS age, hippo_strength(${FACT_COLUMNS}, :now) AS strength, ` +
      `hippo_band(${FACT_COLUMNS}, :now) AS band FROM memories WHERE ${IN_PROJECT} ORDER BY created, id LIMIT :cap`,
  ).all({ ...binds, cap: SCATTER_POINTS_MAX }) as Array<{
    id: string;
    layer: Layer;
    age: number;
    strength: number;
    band: number;
  }>;
  const points = rows.map((r) => ({
    id: r.id,
    ageDays: r.age,
    strength: r.strength,
    layer: layerIndex(r.layer),
    band: r.band,
  }));
  return { mode: 'points', maxAgeDays, points } satisfies ScatterRows;
}

interface ScatterOptions {
  readonly tenantId: string;
  readonly origin: Origin;
  readonly nowMs: number;
  readonly tally: ProjectTally;
}

function scatter(db: DatabaseSyncLike, { tenantId, origin, nowMs, tally }: ScatterOptions) {
  const maxAgeDays = Math.max(1, Math.ceil(tally.maxAgeDays));
  const binds = { tenant: tenantId, origin, now: nowMs };
  if (tally.live <= SCATTER_POINTS_MAX) return scatterPoints(db, binds, maxAgeDays);
  // SAFETY: an aggregate with no GROUP BY always answers one row.
  const row = cachedStatement(
    db,
    `SELECT hippo_scatter_grid(${FACT_COLUMNS}, :now, :span) AS cells FROM memories WHERE ${IN_PROJECT}`,
  ).get({ ...binds, span: Math.log10(maxAgeDays + 1) }) as { cells: SqlValue };
  const t = tallyOf(row.cells);
  const cells = LAYER_ORDER.map((_, l) =>
    Array.from(t.subarray(l * GRID_CELLS, (l + 1) * GRID_CELLS)),
  );
  return { mode: 'grid', maxAgeDays, cells } satisfies ScatterRows;
}

function project(
  db: DatabaseSyncLike,
  tenantId: string,
  origin: Origin,
  nowMs: number,
): { tally: ProjectTally; scatter: ScatterRows } | null {
  return withReadSnapshot(db, () => {
    // SAFETY: an aggregate with no GROUP BY always answers one row.
    const row = cachedStatement(
      db,
      `SELECT COUNT(*) AS n, hippo_project_tally(${FACT_COLUMNS}, ${EMBEDDED}, :now) AS tally ` +
        `FROM memories WHERE ${IN_PROJECT}`,
    ).get({ tenant: tenantId, origin, now: nowMs }) as {
      n: number;
      tally: SqlValue;
    };
    if (Number(row.n) === 0) return null;
    // SAFETY: an aggregate with no GROUP BY always answers one row.
    const conflicts = cachedStatement(
      db,
      `WITH ${OPEN_PAIRS} SELECT COUNT(*) AS n FROM open_pairs WHERE pa IS :origin OR pb IS :origin`,
    ).get({ tenant: tenantId, origin }) as { n: number };
    const tally = projectTally(origin, row.tally, Number(conflicts.n));
    return { tally, scatter: scatter(db, { tenantId, origin, nowMs, tally }) };
  });
}

function search(db: DatabaseSyncLike, tenantId: string, needle: string): SearchTally[] {
  const holds = textFilter(db, needle);
  // SAFETY: one row per origin_project, each a count and a sum.
  const rows = cachedStatement(
    db,
    `SELECT origin_project AS origin, COUNT(*) AS live, ` +
      `SUM(${holds.sql}) AS hits, ${SEEN} ` +
      `FROM memories WHERE tenant_id = :tenant AND ${LIVE} GROUP BY origin_project ORDER BY seen`,
  ).all({ tenant: tenantId, ...holds.binds }) as Array<{
    origin: Origin;
    live: number;
    hits: number;
    seen: string;
  }>;
  return rows.map((row) => ({
    origin: row.origin,
    live: Number(row.live),
    hits: Number(row.hits),
  }));
}

/** Whether `id` has a stored vector; false on a store that has never held one. Runs on the held
 * reader, so its statement is prepared once. */
function hasVector(db: DatabaseSyncLike, id: string): boolean {
  if (!tableExists(db, 'memory_vectors')) return false;
  return (
    cachedStatement(db, 'SELECT 1 FROM memory_vectors WHERE memory_id = ?').get(id) !== undefined
  );
}

/** Opens the store writable with the dashboard's functions scored by `rules`. */
function dashboardOpener(rules: StoreModel): HandleOpener {
  return (root, opens) => {
    const db = openStore(root, opens);
    useDashboardFunctions(db, rules);
    return db;
  };
}

interface HeldReader {
  reader(): DatabaseSyncLike | null;
  listsOn(db: DatabaseSyncLike): MemoryLists;
  close(): void;
}

/** One read-only connection, opened once hippo.db exists, and the sorted lists kept on it. */
function heldReader(hippoRoot: string, files: StoreFiles, migrate: () => void): HeldReader {
  let held: DatabaseSyncLike | null = null;
  let lists: MemoryLists | null = null;
  return {
    reader: () => {
      if (held === null && fs.existsSync(getHippoDbPath(hippoRoot))) {
        held = files.opens.grant.openReadOnly(hippoRoot);
      }
      return held;
    },
    // The first list runs the open the other reads run, so a pending migration lands before it
    // sorts.
    listsOn: (db) => {
      if (lists !== null) return lists;
      migrate();
      useDashboardFunctions(db, files);
      lists = new MemoryLists(db, files);
      return lists;
    },
    close: () => {
      if (held !== null) closeHippoDb(held);
      held = null;
      lists = null;
    },
  };
}

type Scans = Pick<DashboardReads, 'totals' | 'project' | 'lessons' | 'search' | 'openConflictsOf'>;

interface LessonModule {
  readonly scan: (
    db: DatabaseSyncLike,
    tenantId: string,
    query: LessonQuery,
    nowMs: number,
  ) => LessonRead;
  readonly load: () => Promise<void>;
}

function lessonModule(files: StoreModel): LessonModule {
  let read: typeof lessons | null = null;
  return {
    scan: (db, tenantId, query, nowMs) => {
      if (read === null) throw new Error('the lessons read ran before its module loaded');
      return read(db, files, tenantId, query, nowMs);
    },
    load: async () => {
      read ??= (await import('./dashboard-lessons.js')).lessons;
    },
  };
}

export function sqliteDashboardReads(hippoRoot: string, rules: SqliteStoreOptions): DashboardReads {
  const { on, files } = handlesOf(hippoRoot, rules);
  const open = dashboardOpener(files);
  const lessonsOf = lessonModule(files);
  const scans = bound<Scans>(
    on,
    {
      totals,
      project,
      lessons: lessonsOf.scan,
      search,
      openConflictsOf: openConflictsNaming,
    },
    open,
  );
  const stored = (): boolean => fs.existsSync(getHippoDbPath(hippoRoot));
  const { reader, listsOn, close } = heldReader(hippoRoot, files, () => on(() => undefined, open));
  return {
    commitCount: () =>
      answered(() => {
        const db = reader();
        return db === null ? null : pragmaDataVersion(db);
      }),
    totals: (tenantId, nowMs) =>
      stored()
        ? scans.totals(tenantId, nowMs)
        : Promise.resolve({ projects: [], excluded: noneExcluded(), openConflicts: 0 }),
    project: (tenantId, origin, nowMs) =>
      stored() ? scans.project(tenantId, origin, nowMs) : Promise.resolve(null),
    lessons: (tenantId, query, nowMs) =>
      stored()
        ? lessonsOf.load().then(() => scans.lessons(tenantId, query, nowMs))
        : Promise.resolve(NO_LESSONS),
    memoryPage: (tenantId, query, nowMs) =>
      answered(() => {
        const db = reader();
        return db === null ? null : listsOn(db).page(tenantId, query, nowMs);
      }),
    search: (tenantId, needle) => (stored() ? scans.search(tenantId, needle) : Promise.resolve([])),
    openConflictsOf: scans.openConflictsOf,
    hasVector: (id) =>
      answered(() => {
        const db = reader();
        return db !== null && hasVector(db, id);
      }),
    close: () => answered(close),
  };
}
