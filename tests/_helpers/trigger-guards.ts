import { both, pick } from './property.js';
import { TENANT, type Row } from './schema-fill.js';
import { attempt, type SqlParam } from './schema-stores.js';
import { given, guard, insertInto, OTHER_TENANT, seeded, updateOf, type TriggerModel } from './trigger-model.js';

export type WriteOp = 'insert' | 'update';

const touch = (column: string): Row => given([[column, 'touched']]);

export function enumGuard(
  at: { readonly table: string; readonly column: string; readonly other: string },
  allowed: readonly string[],
  nullRefused: boolean,
  op: WriteOp,
): TriggerModel {
  const { table, column, other } = at;
  const pool: SqlParam[] = [
    ...allowed,
    null,
    'zz',
    '',
    ...allowed.map((text) => text.toUpperCase()),
    ...allowed.map((text) => `${text} `),
  ];
  return guard(both(pick(pool), pick(op === 'update' ? [true, false] : [true])), (db, [value, touched]) => {
    const seeder = seeded(db);
    const bad = value === null ? nullRefused : !allowed.includes(String(value));
    const reason = bad ? 'raise' : null;
    if (op === 'insert') {
      return { reason, error: insertInto(db, table, seeder.values(table, given([[column, value]]))) };
    }
    const base = seeder.row(table);
    if (!touched) return { reason: null, error: updateOf(db, table, base, touch(other)) };
    return { reason, error: updateOf(db, table, base, given([[column, value]])) };
  });
}

const MEMORY_CHOICES = ['none', 'same', 'other', 'missing'] as const;
type MemoryChoice = (typeof MEMORY_CHOICES)[number];
const TENANTS = [TENANT, OTHER_TENANT] as const;

function tenantMemories(seeder: ReturnType<typeof seeded>): Map<MemoryChoice, { id: SqlParam; tenant?: string }> {
  return new Map<MemoryChoice, { id: SqlParam; tenant?: string }>([
    ['none', { id: null }],
    ['same', { id: seeder.row('memories').get('id')!, tenant: TENANT }],
    ['other', { id: seeder.row('memories', given([['tenant_id', OTHER_TENANT]])).get('id')!, tenant: OTHER_TENANT }],
    ['missing', { id: 'no-such-memory' }],
  ]);
}

export function tenantMatchInsert(table: string): TriggerModel {
  return guard(both(pick(MEMORY_CHOICES), pick(TENANTS)), (db, [choice, tenant]) => {
    const seeder = seeded(db);
    const memory = tenantMemories(seeder).get(choice)!;
    const row = seeder.values(
      table,
      given([
        ['memory_id', memory.id],
        ['tenant_id', tenant],
      ]),
    );
    const clash = memory.tenant !== undefined && memory.tenant !== tenant;
    return { reason: clash ? 'raise' : null, error: insertInto(db, table, row) };
  });
}

const KEEP = 'keep' as const;

export function tenantMatchUpdate(table: string): TriggerModel {
  const gen = both(both(pick(['none', 'same'] as const), pick([...MEMORY_CHOICES, KEEP])), pick([...TENANTS, KEEP]));
  return guard(gen, (db, [[start, setMemory], setTenant]) => {
    const seeder = seeded(db);
    const memories = tenantMemories(seeder);
    const base = seeder.row(table, given([['memory_id', memories.get(start)!.id]]));
    const set = new Map<string, SqlParam>();
    if (setMemory !== KEEP) set.set('memory_id', memories.get(setMemory)!.id);
    if (setTenant !== KEEP) set.set('tenant_id', setTenant);
    if (set.size === 0) set.set('created_at', 'touched');
    const memory = setMemory === KEEP ? memories.get(start)! : memories.get(setMemory)!;
    const tenant = setTenant === KEEP ? TENANT : setTenant;
    const fires = memory.id !== null && (memory.id !== base.get('memory_id') || tenant !== TENANT);
    const clash = fires && memory.tenant !== undefined && memory.tenant !== tenant;
    return { reason: clash ? 'raise' : null, error: updateOf(db, table, base, set) };
  });
}

export function supersedeTenant(table: string): TriggerModel {
  const targets = ['null', 'same', 'other', 'missing', KEEP] as const;
  const gen = both(both(pick(['none', 'same'] as const), pick(targets)), pick([OTHER_TENANT, KEEP]));
  return guard(gen, (db, [[start, target], setTenant]) => {
    const seeder = seeded(db);
    const unlinked = given([['memory_id', null]]);
    const same = seeder.row(table, unlinked).get('id')!;
    const other = seeder
      .row(
        table,
        given([
          ['memory_id', null],
          ['tenant_id', OTHER_TENANT],
        ]),
      )
      .get('id')!;
    const rows = new Map<string, { id: SqlParam; tenant?: string }>([
      ['null', { id: null }],
      ['none', { id: null }],
      ['same', { id: same, tenant: TENANT }],
      ['other', { id: other, tenant: OTHER_TENANT }],
      ['missing', { id: 987_654_321 }],
    ]);
    const old = rows.get(start)!;
    const base = seeder.row(
      table,
      given([
        ['memory_id', null],
        ['superseded_by', old.id],
      ]),
    );
    const set = new Map<string, SqlParam>();
    if (target !== KEEP) set.set('superseded_by', rows.get(target)!.id);
    if (setTenant !== KEEP) set.set('tenant_id', setTenant);
    if (set.size === 0) set.set('created_at', 'touched');
    const next = target === KEEP ? old : rows.get(target)!;
    const tenant = setTenant === KEEP ? TENANT : setTenant;
    const fires = next.id !== null && next.id !== old.id;
    const clash = fires && next.tenant !== undefined && next.tenant !== tenant;
    return { reason: clash ? 'raise' : null, error: updateOf(db, table, base, set) };
  });
}

export function rawAppendOnly(): TriggerModel {
  return guard(pick(['raw', 'distilled', 'superseded', 'archived']), (db, kind) => {
    const memory = seeded(db).row('memories', given([['kind', kind]]));
    const error = attempt(db, 'DELETE FROM memories WHERE id = ?', [memory.get('id')!]);
    return { reason: kind === 'raw' ? 'raise' : null, error };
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
  const gen = both(both(pick(REFERENCES), pick(kinds)), pick([KEEP, OTHER_TENANT]));
  return guard(gen, (db, [[reference, kind], tenant]) => {
    const seeder = seeded(db);
    const memory = seeder.row('memories');
    const referrer = REFERRERS.get(reference);
    if (referrer !== undefined) seeder.row(referrer, given([['memory_id', memory.get('id')!]]));
    const set = new Map<string, SqlParam>();
    if (kind !== KEEP) set.set('kind', kind);
    if (tenant !== KEEP) set.set('tenant_id', tenant);
    if (set.size === 0) set.set('content', 'touched');
    const changed = (kind !== KEEP && kind !== 'distilled') || tenant !== KEEP;
    const reason = changed && referrer !== undefined ? 'raise' : null;
    return { reason, error: updateOf(db, 'memories', memory, set) };
  });
}

export function noTenantMoveWhenReferenced(): TriggerModel {
  const gen = both(pick(['none', 'from', 'to', 'both'] as const), pick([KEEP, OTHER_TENANT]));
  return guard(gen, (db, [reference, tenant]) => {
    const seeder = seeded(db);
    const memory = seeder.row('memories');
    const entity = seeder.row('entities', given([['memory_id', memory.get('id')!]]));
    attempt(db, 'DELETE FROM memories WHERE id = ?', [memory.get('id')!]);
    const id = entity.get('id')!;
    if (reference === 'from' || reference === 'both') seeder.row('relations', given([['from_entity_id', id]]));
    if (reference === 'to' || reference === 'both') seeder.row('relations', given([['to_entity_id', id]]));
    const set = tenant === KEEP ? touch('name') : given([['tenant_id', tenant]]);
    const reason = tenant !== KEEP && reference !== 'none' ? 'raise' : null;
    return { reason, error: updateOf(db, 'entities', entity, set) };
  });
}
