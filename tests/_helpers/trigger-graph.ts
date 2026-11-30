import { both, map, pick, type Gen } from './property.js';
import { TENANT, type Seeder } from './schema-fill.js';
import type { SqlParam } from './schema-stores.js';
import { given, guard, insertInto, OTHER_TENANT, seeded, updateOf, type TriggerModel } from './trigger-model.js';

const MEMORIES = ['none', 'distilled', 'superseded', 'raw', 'distilled-other', 'missing'] as const;
type MemoryPick = (typeof MEMORIES)[number];
const SOURCE_KINDS = ['distilled', 'superseded'] as const;
const TENANTS = [TENANT, OTHER_TENANT] as const;
const OBJECT_TABLES = new Map([
  ['decision', 'decisions'],
  ['policy', 'policies'],
  ['customer', 'customer_notes'],
  ['project', 'project_briefs'],
]);
const OBJECT_STATES = ['active', 'superseded', 'closed', 'other', 'missing'] as const;
const OBJECTS = [
  'none',
  'type-only',
  'id-only',
  ...[...OBJECT_TABLES.keys()].flatMap((type) => OBJECT_STATES.map((state) => `${type}:${state}`)),
] as const;

interface MemoryFact {
  readonly id: SqlParam;
  readonly kind?: string;
  readonly tenant?: string;
}

interface ObjectFact {
  readonly type: string | null;
  readonly id: SqlParam;
  readonly live: ReadonlySet<string>;
}

interface GraphWorld {
  readonly memories: ReadonlyMap<MemoryPick, MemoryFact>;
  readonly objects: ReadonlyMap<string, ObjectFact>;
  readonly entities: ReadonlyMap<string, SqlParam>;
}

function memoriesOf(seeder: Seeder): Map<MemoryPick, MemoryFact> {
  const made = (kind: string, tenant: string): MemoryFact => ({
    id: seeder
      .row(
        'memories',
        given([
          ['kind', kind],
          ['tenant_id', tenant],
        ]),
      )
      .get('id')!,
    kind,
    tenant,
  });
  return new Map<MemoryPick, MemoryFact>([
    ['none', { id: null }],
    ['distilled', made('distilled', TENANT)],
    ['superseded', made('superseded', TENANT)],
    ['raw', made('raw', TENANT)],
    ['distilled-other', made('distilled', OTHER_TENANT)],
    ['missing', { id: 'no-such-memory' }],
  ]);
}

function objectsOf(seeder: Seeder): Map<string, ObjectFact> {
  const facts = new Map<string, ObjectFact>([
    ['none', { type: null, id: null, live: new Set() }],
    ['type-only', { type: 'decision', id: null, live: new Set() }],
    ['id-only', { type: null, id: 987_654_320, live: new Set() }],
  ]);
  for (const [type, table] of OBJECT_TABLES) {
    for (const state of OBJECT_STATES) {
      const tenant = state === 'other' ? OTHER_TENANT : TENANT;
      const status = state === 'other' || state === 'missing' ? 'active' : state;
      const row = seeder.row(
        table,
        given([
          ['memory_id', null],
          ['tenant_id', tenant],
          ['status', status],
        ]),
      );
      const id = state === 'missing' ? 987_654_321 : row.get('id')!;
      const live = state === 'missing' || status === 'closed' ? new Set<string>() : new Set([tenant]);
      facts.set(`${type}:${state}`, { type, id, live });
    }
  }
  return facts;
}

function worldOf(seeder: Seeder): GraphWorld {
  const memories = memoriesOf(seeder);
  const entityIn = (memory: MemoryPick): SqlParam =>
    seeder
      .row(
        'entities',
        given([
          ['memory_id', memories.get(memory)!.id],
          ['tenant_id', memories.get(memory)!.tenant!],
        ]),
      )
      .get('id')!;
  return {
    memories,
    objects: objectsOf(seeder),
    entities: new Map([
      [TENANT, entityIn('distilled')],
      [OTHER_TENANT, entityIn('distilled-other')],
    ]),
  };
}

interface GraphRow {
  readonly memory: MemoryPick;
  readonly sourceKind: string;
  readonly tenant: string;
  readonly object: string;
  readonly from: string;
  readonly to: string;
}

const graphRow: Gen<GraphRow> = map(
  both(
    both(both(pick(MEMORIES), pick(SOURCE_KINDS)), both(pick(TENANTS), pick(OBJECTS))),
    both(pick(TENANTS), pick(TENANTS)),
  ),
  ([[[memory, sourceKind], [tenant, object]], [from, to]]) => ({ memory, sourceKind, tenant, object, from, to }),
);

function columnsOf(world: GraphWorld, row: GraphRow, edges: boolean): [string, SqlParam][] {
  const object = world.objects.get(row.object)!;
  const columns: [string, SqlParam][] = [
    ['memory_id', world.memories.get(row.memory)!.id],
    ['source_kind', row.sourceKind],
    ['tenant_id', row.tenant],
    ['source_object_type', object.type],
    ['source_object_id', object.id],
  ];
  if (edges) {
    columns.push(['from_entity_id', world.entities.get(row.from)!], ['to_entity_id', world.entities.get(row.to)!]);
  }
  return columns;
}

function memoryReason(world: GraphWorld, row: GraphRow): string | null {
  const memory = world.memories.get(row.memory)!;
  if (memory.kind !== undefined && row.sourceKind !== memory.kind) return 'kind';
  if (memory.tenant !== undefined && row.tenant !== memory.tenant) return 'tenant';
  return null;
}

function objectReason(world: GraphWorld, row: GraphRow): string | null {
  const object = world.objects.get(row.object)!;
  if (object.type === null || object.id === null) return null;
  return object.live.has(row.tenant) ? null : object.type;
}

function edgeReason(row: GraphRow): string | null {
  if (row.tenant !== row.from) return 'from';
  return row.tenant !== row.to ? 'to' : null;
}

function insertReason(world: GraphWorld, row: GraphRow, edges: boolean): string | null {
  const object = world.objects.get(row.object)!;
  if ((object.type === null) !== (object.id === null)) return 'all-or-none';
  if (row.memory === 'none' && object.id === null) return 'needs-source';
  return memoryReason(world, row) ?? objectReason(world, row) ?? (edges ? edgeReason(row) : null);
}

const BASE: GraphRow = {
  memory: 'distilled',
  sourceKind: 'distilled',
  tenant: TENANT,
  object: 'none',
  from: TENANT,
  to: TENANT,
};
const FIELDS = ['memory', 'sourceKind', 'tenant', 'object', 'from', 'to'] as const;
type Field = (typeof FIELDS)[number];

const flag = pick([false, false, true]);
const flags: Gen<boolean[]> = map(
  both(both(both(flag, flag), both(flag, flag)), both(flag, flag)),
  ([[[a, b], [c, d]], [e, f]]) => [a, b, c, d, e, f],
);

function moved(target: GraphRow, changed: ReadonlySet<Field>): GraphRow {
  const take = <K extends Field>(field: K): GraphRow[K] => (changed.has(field) ? target[field] : BASE[field]);
  return {
    memory: take('memory'),
    sourceKind: take('sourceKind'),
    tenant: take('tenant'),
    object: take('object'),
    from: take('from'),
    to: take('to'),
  };
}

export function graphInsert(table: 'entities' | 'relations'): TriggerModel {
  const edges = table === 'relations';
  return guard(both(graphRow, flags), (db, [target, chosen]) => {
    const row = moved(target, new Set(FIELDS.filter((_, i) => chosen[i])));
    const seeder = seeded(db);
    const world = worldOf(seeder);
    const values = seeder.values(table, new Map(columnsOf(world, row, edges)));
    return { reason: insertReason(world, row, edges), error: insertInto(db, table, values) };
  });
}

function updateReason(world: GraphWorld, row: GraphRow, changed: ReadonlySet<Field>, edges: boolean): string | null {
  const watched = edges ? FIELDS : FIELDS.filter((field) => field !== 'from' && field !== 'to');
  if (!watched.some((field) => changed.has(field))) return null;
  const object = world.objects.get(row.object)!;
  if ((object.type === null) !== (object.id === null)) return 'all-or-none';
  const repointed = changed.has('object') || changed.has('tenant');
  const fromObject = repointed ? objectReason(world, row) : null;
  return memoryReason(world, row) ?? fromObject ?? (edges ? edgeReason(row) : null);
}

export function graphUpdate(table: 'entities' | 'relations'): TriggerModel {
  const edges = table === 'relations';
  return guard(both(graphRow, flags), (db, [target, chosen]) => {
    const seeder = seeded(db);
    const world = worldOf(seeder);
    const base = seeder.row(table, new Map(columnsOf(world, BASE, edges)));
    const changed = new Set(FIELDS.filter((field, i) => chosen[i] && (edges || (field !== 'from' && field !== 'to'))));
    const row = moved(target, changed);
    const real = new Set(FIELDS.filter((field) => row[field] !== BASE[field]));
    const set = new Map(columnsOf(world, row, edges).filter(([column]) => setColumn(column, changed)));
    if (set.size === 0) set.set('created_at', 'touched');
    return { reason: updateReason(world, row, real, edges), error: updateOf(db, table, base, set) };
  });
}

function setColumn(column: string, changed: ReadonlySet<Field>): boolean {
  if (column === 'memory_id') return changed.has('memory');
  if (column === 'source_kind') return changed.has('sourceKind');
  if (column === 'tenant_id') return changed.has('tenant');
  if (column === 'from_entity_id') return changed.has('from');
  if (column === 'to_entity_id') return changed.has('to');
  return changed.has('object');
}

const QUEUE_MEMORIES = ['distilled', 'superseded', 'raw', 'distilled-other', 'missing'] as const;

export function queueGuard(op: 'insert' | 'update'): TriggerModel {
  const gen = both(both(pick(QUEUE_MEMORIES), pick(SOURCE_KINDS)), pick(TENANTS));
  return guard(gen, (db, [[memory, kind], tenant]) => {
    const seeder = seeded(db);
    const memories = memoriesOf(seeder);
    const fact = memories.get(memory)!;
    const columns = new Map<string, SqlParam>([
      ['memory_id', fact.id],
      ['kind', kind],
      ['tenant_id', tenant],
    ]);
    const reason =
      fact.kind !== undefined && kind !== fact.kind
        ? 'kind'
        : fact.tenant !== undefined && tenant !== fact.tenant
          ? 'tenant'
          : null;
    if (op === 'insert') {
      return {
        reason,
        error: insertInto(db, 'graph_extraction_queue', seeder.values('graph_extraction_queue', columns)),
      };
    }
    const base = seeder.row('graph_extraction_queue', given([['memory_id', memories.get('distilled')!.id]]));
    const unchanged = memory === 'distilled' && kind === 'distilled' && tenant === TENANT;
    return {
      reason: unchanged ? null : reason,
      error: updateOf(db, 'graph_extraction_queue', base, columns),
    };
  });
}
