// GraphReads answers: the same rows, the same order, the same rows hidden and the same truncated flag.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rmSync } from 'node:fs';
import type { StoreActor } from '../../src/base/scope/recall-scope.js';
import type { GraphRows, GraphViewQuery, GraphWalkQuery } from '../../src/base/ports/store.js';
import {
  runOnFixture,
  seedTwoTenants,
  TENANT_A,
  TENANT_B,
  type GroupCall,
  type TwoTenantFixture,
} from '../_helpers/store-conformance.js';
import type { AuditEvent } from '../../src/base/ports/store/types.js';
import { BULK_TENANT, HELD_SCOPE, MANY, seedGraphRows, type SeededGraph } from '../_helpers/graph-reads-seed.js';
import { both, forAll, int } from '../_helpers/property.js';

type Call<R = GraphRows> = GroupCall<'graphReads', R>;
type Edge = readonly [from: number, to: number];

/** The rows by id, which is all most cases need to tell one answer from another. */
interface RowIds {
  readonly entities: readonly number[];
  readonly relations: readonly Edge[];
  readonly truncated: boolean;
}

const ADMIN: StoreActor = { role: 'admin' };
const MEMBER: StoreActor = { role: 'member' };
const GRANTED: StoreActor = { role: 'member', scopes: [HELD_SCOPE] };
const ALICE: StoreActor = { role: 'member', owner: 'alice' };

let fixture: TwoTenantFixture;
let g: SeededGraph;
let auditBefore: readonly AuditEvent[];
interface IdLists {
  readonly entities: number[];
  readonly relations: Edge[];
}
/** Tenant A's entities and relations, newest first. */
let newest: IdLists;
/** What a walk from Hub holds, and the relations among those five. */
let aroundHub: IdLists;

const rows =
  (query: Partial<GraphViewQuery> = {}, tenantId = TENANT_A): Call =>
  (group) =>
    group.graphRows(tenantId, { limit: 100, ...query });
const walk =
  (tenantId: string, query: GraphWalkQuery): Call =>
  (group) =>
    group.graphRows(tenantId, query);
const without = <T>(items: readonly T[], ...gone: readonly T[]): T[] => items.filter((item) => !gone.includes(item));
const ids = (entities: readonly number[], relations: readonly Edge[], truncated = false): RowIds => ({
  entities,
  relations,
  truncated,
});

/** The answers, with nothing appended to the audit log. */
async function answers<R>(calls: readonly Call<R>[]): Promise<R[]> {
  const sqlite = await runOnFixture(fixture, 'graphReads', calls);
  expect(sqlite.audit).toEqual(auditBefore);
  return sqlite.outcomes.map((o) => {
    if ('error' in o) throw new Error(o.error);
    return o.value;
  });
}

/** A walk by memory or by entity: its entity ids, with no relations and never truncated. */
async function entityIds(calls: readonly Call[]): Promise<number[][]> {
  return (await readIds(calls)).map(({ entities, ...rest }) => {
    expect(rest).toEqual({ relations: [], truncated: false });
    return [...entities];
  });
}

/** A walk by neighbor: its relations as edges, with no entities and never truncated. */
async function edges(calls: readonly Call[]): Promise<Edge[][]> {
  return (await readIds(calls)).map(({ relations, ...rest }) => {
    expect(rest).toEqual({ entities: [], truncated: false });
    return [...relations];
  });
}

async function readIds(calls: readonly Call[]): Promise<RowIds[]> {
  return (await answers(calls)).map((read) =>
    ids(
      read.entities.map((e) => e.id),
      read.relations.map((r): Edge => [r.fromEntityId, r.toEntityId]),
      read.truncated,
    ),
  );
}

beforeAll(async () => {
  fixture = seedTwoTenants();
  g = await seedGraphRows(fixture.dir);
  const { e } = g;
  newest = {
    entities: [e.anchored, e.shared, e.lone, e.twinOpen, e.twinHeld, e.mine, e.secret, e.spoke2, e.spoke1, e.hub],
    relations: [
      [e.shared, e.hub],
      [e.secret, e.mine],
      [e.hub, e.secret],
      [e.spoke1, e.spoke2],
      [e.hub, e.spoke2],
      [e.hub, e.spoke1],
    ],
  };
  aroundHub = {
    entities: [e.hub, e.spoke1, e.spoke2, e.secret, e.shared],
    relations: without(newest.relations, newest.relations[1]!),
  };
  auditBefore = (await runOnFixture(fixture, 'graphReads', [])).audit;
});

afterAll(() => {
  rmSync(fixture.dir, { recursive: true, force: true });
});

describe('GraphReads.graphRows over the whole graph', () => {
  it('hides a row whose memory the reader may not read, keeps a relation whose end is hidden, and judges truncated before hiding', async () => {
    const { e } = g;
    const heldEdge = newest.relations[1]!;
    const [member, admin, granted, alice, memberAtCap, memberTwo] = await readIds([
      rows({ reader: MEMBER }),
      rows({ reader: ADMIN }),
      rows({ reader: GRANTED }),
      rows({ reader: ALICE }),
      rows({ reader: MEMBER, limit: 10 }),
      rows({ reader: MEMBER, limit: 2 }),
    ]);
    const memberSees = ids(without(newest.entities, e.twinHeld, e.mine, e.secret), without(newest.relations, heldEdge));
    expect(member).toEqual(memberSees);
    expect(admin).toEqual(ids(without(newest.entities, e.mine), newest.relations));
    expect(granted).toEqual(admin);
    expect(alice).toEqual(ids(without(newest.entities, e.twinHeld, e.secret), without(newest.relations, heldEdge)));
    expect(memberAtCap).toEqual({ ...memberSees, truncated: true });
    // The hidden relation is not replaced by the next newest one.
    expect(memberTwo).toEqual(ids([e.anchored, e.shared], [[e.shared, e.hub]], true));
  });
});

describe('GraphReads.graphRows from a name', () => {
  it('stops joining once it holds limit ids, taking the newest relations first, and says truncated at every cap it meets', async () => {
    const { e } = g;
    const byLimit = await readIds([1, 2, 3, 4, 5, 6, 7].map((limit) => rows({ entity: 'Hub', limit })));
    const [sharedHub, hubSecret, , hubSpoke2] = aroundHub.relations;
    expect(byLimit).toEqual([
      ids([e.hub], [], true),
      ids([e.hub, e.shared], [sharedHub!], true),
      ids([e.hub, e.secret, e.shared], [sharedHub!, hubSecret!], true),
      ids([e.hub, e.spoke2, e.secret, e.shared], [sharedHub!, hubSecret!, hubSpoke2!], true),
      // Every neighbor fits, and the relations among them come back exactly limit long.
      ids(aroundHub.entities, aroundHub.relations, true),
      ids(aroundHub.entities, aroundHub.relations, false),
      ids(aroundHub.entities, aroundHub.relations, false),
    ]);
  });
});

describe('GraphReads walk reads', () => {
  it('maps memory ids to their entities, by id in each 400, inside the asking tenant', async () => {
    const { e, memories, many } = g;
    const [both, team, otherTenant, none, bulk] = await entityIds([
      walk(TENANT_A, { by: 'memory', ids: [memories.held, memories.team] }),
      walk(TENANT_A, { by: 'memory', ids: [memories.team] }),
      walk(TENANT_B, { by: 'memory', ids: [memories.team] }),
      walk(TENANT_A, { by: 'memory', ids: [] }),
      walk(BULK_TENANT, { by: 'memory', ids: ['mem_gbulk'] }),
    ]);
    expect(both).toEqual([e.hub, e.spoke1, e.spoke2, e.secret, e.twinHeld, e.twinOpen, e.lone, e.shared]);
    expect(team).toEqual([e.hub, e.spoke1, e.spoke2, e.twinOpen, e.lone, e.shared]);
    expect([otherTenant, none]).toEqual([[], []]);
    expect(bulk).toEqual([e.tailA, e.tailB, ...many]);
  });

  it('reads entities by id, in id order inside each 400 asked, and never from another tenant', async () => {
    const { e, many } = g;
    const [scrambled, crossTenant, reversed, none] = await entityIds([
      walk(TENANT_A, { by: 'entity', ids: [e.shared, e.hub, e.secret] }),
      walk(TENANT_A, { by: 'entity', ids: [e.sharedB, e.hub] }),
      walk(BULK_TENANT, { by: 'entity', ids: [...many].reverse() }),
      walk(TENANT_A, { by: 'entity', ids: [] }),
    ]);
    expect(scrambled).toEqual([e.hub, e.secret, e.shared]);
    expect(crossTenant).toEqual([e.hub]);
    // The first 400 asked are the last 400 made, so they come back before the five oldest.
    expect(reversed).toEqual([...many.slice(MANY - 400), ...many.slice(0, MANY - 400)]);
    expect(none).toEqual([]);
  });

  it('keeps the newest limit neighbor relations regardless of how many batches ids span or where each sits', async () => {
    const { e, many } = g;
    const first = many[0]!;
    const last = many[MANY - 1]!;
    const filler = many.slice(1, 400);
    const tailPool = many.slice(400, MANY - 1);
    const caseGen = both(both(int(0, 399), int(0, tailPool.length)), int(1, 2));
    await forAll(0x4201, 10, caseGen, async ([[pos, tailPad], limit]) => {
      const batch0 = [...filler.slice(0, pos), first, ...filler.slice(pos)];
      const batch1 = [...tailPool.slice(0, tailPad), last];
      const [got] = await edges([walk(BULK_TENANT, { by: 'neighbor', ids: [...batch0, ...batch1], limit })]);
      const newest: Edge[] = [
        [last, e.tailB],
        [first, e.tailA],
      ];
      const key = (edge: Edge): string => edge.join('-');
      expect(got.map(key).sort()).toEqual(newest.slice(0, limit).map(key).sort());
    });
  });
});
