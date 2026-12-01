import { insertSql, layoutOf, present, TENANT, type Row, type Seeder } from './schema-fill.js';
import type { DatabaseSyncLike } from '../../src/db/index.js';
import { attempt, type SqlParam } from './schema-stores.js';
import {
  deleteOf,
  given,
  guard,
  insertInto,
  OTHER_TENANT,
  product,
  updateOf,
  type TriggerModel,
  type Write,
} from './trigger-model.js';

export type WriteOp = 'insert' | 'update';

const touch = (column: string): Row => given([[column, 'touched']]);
const RAISE = 'raise';
const none = (): undefined => undefined;

interface EnumRule {
  readonly column: string;
  readonly other: string;
  readonly allowed: readonly string[];
  readonly nullRefused: boolean;
  readonly message: string;
}

const ENUMS = new Map<string, EnumRule>([
  [
    'memories',
    {
      column: 'kind',
      other: 'content',
      allowed: ['raw', 'distilled', 'superseded', 'archived'],
      nullRefused: true,
      message: 'invalid kind: must be raw|distilled|superseded|archived (not null)',
    },
  ],
  [
    'memory_conflicts',
    {
      column: 'status',
      other: 'reason',
      allowed: ['open', 'resolved'],
      nullRefused: false,
      message: 'invalid conflict status: must be open|resolved',
    },
  ],
  [
    'task_snapshots',
    {
      column: 'status',
      other: 'summary',
      allowed: ['active', 'superseded', 'cleared', 'done', 'session-ended'],
      nullRefused: false,
      message: 'invalid task snapshot status: must be active|superseded|cleared|done|session-ended',
    },
  ],
]);

export function enumGuard(table: string, op: WriteOp): TriggerModel {
  const { column, other, allowed, nullRefused, message } = ENUMS.get(table)!;
  const pool: SqlParam[] = [
    ...allowed,
    null,
    'zz',
    '',
    ...allowed.map((text) => text.toUpperCase()),
    ...allowed.map((text) => `${text} `),
  ];
  const cases: [SqlParam, boolean][] = [
    ...pool.map((value): [SqlParam, boolean] => [value, true]),
    ...(op === 'update' ? [allowed[0]!].map((value): [SqlParam, boolean] => [value, false]) : []),
  ];
  return guard({
    messages: new Map([[RAISE, message]]),
    blocked: new Map([['not-null', `NOT NULL constraint failed: ${table}.${column}`]]),
    cases,
    setup: none,
    run: (db, seeder, _world, [value, touched]) => {
      const bad = value === null ? nullRefused : !allowed.includes(String(value));
      const reason = bad ? RAISE : value === null ? 'not-null' : null;
      if (op === 'insert') {
        return { reason, write: insertInto(db, table, seeder.values(table, given([[column, value]]))) };
      }
      const base = seeder.row(table);
      if (!touched) return { reason: null, write: updateOf(db, table, base, touch(other)) };
      return { reason, write: updateOf(db, table, base, given([[column, value]])) };
    },
  });
}

const MEMORY_CHOICES = ['none', 'same', 'other', 'missing'] as const;
type MemoryChoice = (typeof MEMORY_CHOICES)[number];
const TENANTS = [TENANT, OTHER_TENANT] as const;
const KEEP = 'keep' as const;

interface Owned {
  readonly id: SqlParam;
  readonly tenant?: string;
}

function tenantMemories(seeder: Seeder): Map<MemoryChoice, Owned> {
  return new Map<MemoryChoice, Owned>([
    ['none', { id: null }],
    ['same', { id: seeder.row('memories').get('id')!, tenant: TENANT }],
    ['other', { id: seeder.row('memories', given([['tenant_id', OTHER_TENANT]])).get('id')!, tenant: OTHER_TENANT }],
    ['missing', { id: 'no-such-memory' }],
  ]);
}

const tenantMessage = (table: string): string =>
  `${table}.tenant_id must match memories.tenant_id for the referenced memory`;

export function tenantMatchInsert(table: string): TriggerModel {
  return guard({
    messages: new Map([[RAISE, tenantMessage(table)]]),
    cases: product(MEMORY_CHOICES, TENANTS),
    setup: tenantMemories,
    run: (db, seeder, memories, [choice, tenant]) => {
      const memory = memories.get(choice)!;
      const row = seeder.values(
        table,
        given([
          ['memory_id', memory.id],
          ['tenant_id', tenant],
        ]),
      );
      const clash = memory.tenant !== undefined && memory.tenant !== tenant;
      const reason = clash ? RAISE : choice === 'missing' ? 'fk' : null;
      return { reason, write: insertInto(db, table, row) };
    },
  });
}

export function tenantMatchUpdate(table: string): TriggerModel {
  const starts = ['none', 'same'] as const;
  return guard({
    messages: new Map([[RAISE, tenantMessage(table)]]),
    cases: product(product(starts, [...MEMORY_CHOICES, KEEP]), [...TENANTS, KEEP]),
    setup: tenantMemories,
    run: (db, seeder, memories, [[start, setMemory], setTenant]) => {
      const base = seeder.row(table, given([['memory_id', memories.get(start)!.id]]));
      const set = new Map<string, SqlParam>();
      if (setMemory !== KEEP) set.set('memory_id', memories.get(setMemory)!.id);
      if (setTenant !== KEEP) set.set('tenant_id', setTenant);
      if (set.size === 0) set.set('created_at', 'touched');
      const memory = setMemory === KEEP ? memories.get(start)! : memories.get(setMemory)!;
      const tenant = setTenant === KEEP ? TENANT : setTenant;
      const fires = memory.id !== null && (memory.id !== base.get('memory_id') || tenant !== TENANT);
      const clash = fires && memory.tenant !== undefined && memory.tenant !== tenant;
      const reason = clash ? RAISE : setMemory === 'missing' ? 'fk' : null;
      return { reason, write: updateOf(db, table, base, set) };
    },
  });
}

const SINGULAR = new Map([
  ['customer_notes', 'customer_note'],
  ['decisions', 'decision'],
  ['policies', 'policy'],
  ['processes', 'process'],
  ['project_briefs', 'project_brief'],
  ['skills', 'skill'],
]);

const successorMessage = (table: string): string =>
  `${table}.superseded_by must reference a ${SINGULAR.get(table)!} in the same tenant`;
const supersededMessage = (table: string): string =>
  `${table}.tenant_id must match the tenant of each ${SINGULAR.get(table)!} it supersedes`;
const SUPERSEDED = 'superseded';
const SUCCESSORS = ['null', 'same', 'other', 'missing'] as const;
const AHEAD = 'ahead';

const unlinked = (pairs: readonly (readonly [string, SqlParam])[] = []): Row => given([['memory_id', null], ...pairs]);

function successorsOf(seeder: Seeder, table: string): Map<string, Owned> {
  const same = seeder.row(table, unlinked()).get('id')!;
  const other = seeder.row(table, unlinked([['tenant_id', OTHER_TENANT]])).get('id')!;
  return new Map<string, Owned>([
    ['null', { id: null }],
    ['none', { id: null }],
    ['same', { id: same, tenant: TENANT }],
    ['other', { id: other, tenant: OTHER_TENANT }],
    ['missing', { id: 987_654_321 }],
  ]);
}

const crosses = (successor: Owned, tenant: string): boolean =>
  successor.id !== null && successor.tenant !== undefined && successor.tenant !== tenant;

function insertAhead(db: DatabaseSyncLike, seeder: Seeder, table: string, tenant: string): Write {
  const layout = layoutOf(db, table);
  const successor = seeder.values(table, unlinked([['tenant_id', tenant]]));
  const first = seeder.values(table, unlinked([['superseded_by', successor.get('id')!]]));
  const marks = `(${layout.columns.map(() => '?').join(', ')})`;
  const values = [first, successor].flatMap((row) => layout.columns.map((column) => row.get(column.name) ?? null));
  const error = attempt(db, `${insertSql(layout)}, ${marks}`, values);
  const landed = error === null && [first, successor].every((row) => present(db, table, row, row));
  return { error, landed };
}

export function supersedeTenantInsert(table: string): TriggerModel {
  return guard({
    messages: new Map([
      [RAISE, successorMessage(table)],
      [SUPERSEDED, supersededMessage(table)],
    ]),
    cases: product([...SUCCESSORS, AHEAD] as const, TENANTS),
    setup: none,
    run: (db, seeder, _world, [target, tenant]) => {
      if (target === AHEAD) {
        return { reason: tenant === TENANT ? null : SUPERSEDED, write: insertAhead(db, seeder, table, tenant) };
      }
      const successor = successorsOf(seeder, table).get(target)!;
      const row = seeder.values(
        table,
        unlinked([
          ['superseded_by', successor.id],
          ['tenant_id', tenant],
        ]),
      );
      const reason = crosses(successor, tenant) ? RAISE : target === 'missing' ? 'fk' : null;
      return { reason, write: insertInto(db, table, row) };
    },
  });
}

export function supersedeTenant(table: string): TriggerModel {
  return guard({
    messages: new Map([[RAISE, successorMessage(table)]]),
    cases: product(product(['none', 'same'] as const, [...SUCCESSORS, KEEP]), [OTHER_TENANT, KEEP] as const),
    setup: none,
    run: (db, seeder, _world, [[start, target], setTenant]) => {
      const rows = successorsOf(seeder, table);
      const old = rows.get(start)!;
      const base = seeder.row(table, unlinked([['superseded_by', old.id]]));
      const set = new Map<string, SqlParam>();
      if (target !== KEEP) set.set('superseded_by', rows.get(target)!.id);
      if (setTenant !== KEEP) set.set('tenant_id', setTenant);
      if (set.size === 0) set.set('created_at', 'touched');
      const next = target === KEEP ? old : rows.get(target)!;
      const tenant = setTenant === KEEP ? TENANT : setTenant;
      const fires = next.id !== old.id || tenant !== TENANT;
      const reason = fires && crosses(next, tenant) ? RAISE : target === 'missing' ? 'fk' : null;
      return { reason, write: updateOf(db, table, base, set) };
    },
  });
}

const MOVED_ID = 987_654_320;

export function supersedeSuccessorTenant(table: string): TriggerModel {
  return guard({
    messages: new Map([[SUPERSEDED, supersededMessage(table)]]),
    cases: product([false, true] as const, ['touch', 'tenant', 'id'] as const),
    setup: none,
    run: (db, seeder, _world, [pointedAt, change]) => {
      const base = seeder.row(table, unlinked());
      if (pointedAt) seeder.row(table, unlinked([['superseded_by', base.get('id')!]]));
      const set =
        change === 'touch'
          ? given([['created_at', 'touched']])
          : given([change === 'tenant' ? ['tenant_id', OTHER_TENANT] : ['id', MOVED_ID]]);
      const reason = !pointedAt || change === 'touch' ? null : change === 'tenant' ? SUPERSEDED : 'fk';
      return { reason, write: updateOf(db, table, base, set) };
    },
  });
}

export function rawAppendOnly(): TriggerModel {
  return guard({
    messages: new Map([[RAISE, 'raw is append-only']]),
    cases: ['raw', 'distilled', 'superseded', 'archived'],
    setup: none,
    run: (db, seeder, _world, kind) => {
      const memory = seeder.row('memories', given([['kind', kind]]));
      return { reason: kind === 'raw' ? RAISE : null, write: deleteOf(db, 'memories', memory) };
    },
  });
}

const REFERENCES = ['none', 'entity', 'relation', 'queue'] as const;
const REFERRERS = new Map([
  ['entity', 'entities'],
  ['relation', 'relations'],
  ['queue', 'graph_extraction_queue'],
]);

export function graphReferencedGuard(): TriggerModel {
  const kinds = [KEEP, 'raw', 'distilled', 'superseded', 'archived'] as const;
  return guard({
    messages: new Map([
      [
        RAISE,
        'cannot change the kind or tenant of a memory while the graph references it (E3.3 graph-on-consolidated guard); a graph-referenced memory is immutable in kind/tenant - rebuild/remove the graph rows first, or rebuild them after supersession',
      ],
    ]),
    cases: product(product(REFERENCES, kinds), [KEEP, OTHER_TENANT] as const),
    setup: none,
    run: (db, seeder, _world, [[reference, kind], tenant]) => {
      const memory = seeder.row('memories');
      const referrer = REFERRERS.get(reference);
      if (referrer !== undefined) seeder.row(referrer, given([['memory_id', memory.get('id')!]]));
      const set = new Map<string, SqlParam>();
      if (kind !== KEEP) set.set('kind', kind);
      if (tenant !== KEEP) set.set('tenant_id', tenant);
      if (set.size === 0) set.set('content', 'touched');
      const changed = (kind !== KEEP && kind !== 'distilled') || tenant !== KEEP;
      const reason = changed && referrer !== undefined ? RAISE : null;
      return { reason, write: updateOf(db, 'memories', memory, set) };
    },
  });
}

export function noTenantMoveWhenReferenced(): TriggerModel {
  return guard({
    messages: new Map([
      [
        RAISE,
        'cannot move an entity cross-tenant while a relation references it as an endpoint (E3.3 graph-on-consolidated guard); rebuild/remove the relations first',
      ],
    ]),
    cases: product(['none', 'from', 'to', 'both'] as const, [KEEP, OTHER_TENANT] as const),
    setup: none,
    run: (db, seeder, _world, [reference, tenant]) => {
      const memory = seeder.row('memories');
      const entity = seeder.row('entities', given([['memory_id', memory.get('id')!]]));
      const unlinked = deleteOf(db, 'memories', memory);
      if (!unlinked.landed) throw new Error(`could not delete the entity's memory: ${unlinked.error}`);
      const id = entity.get('id')!;
      if (reference === 'from' || reference === 'both') seeder.row('relations', given([['from_entity_id', id]]));
      if (reference === 'to' || reference === 'both') seeder.row('relations', given([['to_entity_id', id]]));
      const set = tenant === KEEP ? touch('name') : given([['tenant_id', tenant]]);
      const reason = tenant !== KEEP && reference !== 'none' ? RAISE : null;
      return { reason, write: updateOf(db, 'entities', entity, set) };
    },
  });
}
