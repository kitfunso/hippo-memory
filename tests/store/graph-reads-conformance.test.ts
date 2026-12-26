// GraphReads answers: the same rows, the same order, the same rows hidden and the same truncated flag.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rmSync } from 'node:fs';
import type { StoreActor } from '../../src/base/scope/recall-scope.js';
import type { GraphRows, GraphViewQuery, GraphWalkQuery } from '../../src/base/ports/store.js';
import type { GraphOp } from '../../src/base/ports/store/graph.js';
import {
  runOnFixture,
  seedTwoTenants,
  TENANT_A,
  TENANT_B,
  type GroupCall,
  type TwoTenantFixture,
} from '../_helpers/store-conformance.js';
import type { AuditEvent } from '../../src/base/ports/store/types.js';
import {
  BULK_TENANT,
  HELD_SCOPE,
  MANY,
  seededAt,
  seedGraphRows,
  SOLO_TENANT,
  type SeededGraph,
} from '../_helpers/graph-reads-seed.js';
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
const EMPTY: RowIds = { entities: [], relations: [], truncated: false };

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
  it('reads nothing for a tenant with no graph, and every field of the rows of the tenants that hold one', async () => {
    const { e, memories } = g;
    const [nobody, solo, newestOfA] = await answers([rows({}, 'nobody'), rows({}, SOLO_TENANT), rows({ limit: 1 })]);
    expect(nobody).toEqual(EMPTY);
    expect(solo).toEqual({
      entities: [
        {
          id: e.solo,
          tenantId: SOLO_TENANT,
          entityType: 'project',
          name: 'Only',
          memoryId: 'mem_gsolo',
          sourceKind: 'distilled',
          createdAt: seededAt(1),
        },
      ],
      relations: [],
      truncated: false,
    });
    expect(newestOfA).toEqual({
      entities: [
        {
          id: e.anchored,
          tenantId: TENANT_A,
          entityType: 'policy',
          name: 'Anchored',
          memoryId: null,
          sourceKind: 'distilled',
          sourceObjectType: 'policy',
          sourceObjectId: expect.any(Number),
          createdAt: seededAt(7),
        },
      ],
      relations: [
        {
          id: expect.any(Number),
          tenantId: TENANT_A,
          fromEntityId: e.shared,
          toEntityId: e.hub,
          relType: 'references',
          memoryId: memories.team,
          sourceKind: 'distilled',
          createdAt: seededAt(12),
        },
      ],
      truncated: true,
    });
  });

  it("lists a tenant newest first, the larger id first inside a shared timestamp, and never another tenant's rows", async () => {
    const { e } = g;
    expect(await readIds([rows(), rows({}, TENANT_B), rows({ reader: MEMBER }, TENANT_B)])).toEqual([
      ids(newest.entities, newest.relations),
      ids([e.otherB, e.sharedB], [[e.sharedB, e.otherB]]),
      ids([e.otherB, e.sharedB], [[e.sharedB, e.otherB]]),
    ]);
  });

  it('keeps the newest rows at, under and over the cap, capping entities and relations each on their own', async () => {
    const { e } = g;
    const [atCap, overCap, relationsAtCap, three, one, soloAtCap, bOne, bTwo, bThree] = await readIds([
      rows({ limit: 10 }),
      rows({ limit: 11 }),
      rows({ limit: 6 }),
      rows({ limit: 3 }),
      rows({ limit: 1 }),
      rows({ limit: 1 }, SOLO_TENANT),
      rows({ limit: 1 }, TENANT_B),
      rows({ limit: 2 }, TENANT_B),
      rows({ limit: 3 }, TENANT_B),
    ]);
    expect(atCap).toEqual(ids(newest.entities, newest.relations, true));
    expect(overCap).toEqual(ids(newest.entities, newest.relations, false));
    expect(relationsAtCap).toEqual(ids(newest.entities.slice(0, 6), newest.relations, true));
    expect(three).toEqual(ids(newest.entities.slice(0, 3), newest.relations.slice(0, 3), true));
    expect(one).toEqual(ids([e.anchored], [[e.shared, e.hub]], true));
    expect(soloAtCap).toEqual(ids([e.solo], [], true));
    expect([bOne, bTwo, bThree]).toEqual([
      ids([e.otherB], [[e.sharedB, e.otherB]], true),
      ids([e.otherB, e.sharedB], [[e.sharedB, e.otherB]], true),
      ids([e.otherB, e.sharedB], [[e.sharedB, e.otherB]], false),
    ]);
  });

  it('hides a row whose memory the reader may not read and a relation with a hidden end, and caps and judges truncated on what shows', async () => {
    const { e } = g;
    const [, heldEdge, secretEdge, spokesEdge] = newest.relations;
    const [member, admin, granted, alice, memberAtAllRows, memberAtCap, memberTwo] = await readIds([
      rows({ reader: MEMBER }),
      rows({ reader: ADMIN }),
      rows({ reader: GRANTED }),
      rows({ reader: ALICE }),
      rows({ reader: MEMBER, limit: 10 }),
      rows({ reader: MEMBER, limit: 7 }),
      rows({ reader: MEMBER, limit: 2 }),
    ]);
    const openEdges = without(newest.relations, heldEdge!, secretEdge!);
    const memberSees = ids(without(newest.entities, e.twinHeld, e.mine, e.secret), openEdges);
    expect(member).toEqual(memberSees);
    expect(admin).toEqual(ids(without(newest.entities, e.mine), without(newest.relations, heldEdge!)));
    expect(granted).toEqual(admin);
    expect(alice).toEqual(ids(without(newest.entities, e.twinHeld, e.secret), openEdges));
    // Ten rows exist and seven show: a cap of ten must not say that three are hidden.
    expect(memberAtAllRows).toEqual(memberSees);
    expect(memberAtCap).toEqual({ ...memberSees, truncated: true });
    expect(memberTwo).toEqual(ids([e.anchored, e.shared], [[e.shared, e.hub], spokesEdge!], true));
  });
});

describe('GraphReads.graphRows from a name', () => {
  it('answers empty and not truncated for a name nobody holds, one in another case, one only another tenant holds and any name in an empty tenant', async () => {
    const empty = await readIds([
      rows({ entity: 'Nope' }),
      rows({ entity: 'hub' }),
      rows({ entity: 'Other' }),
      rows({ entity: 'Other', limit: 1 }),
      rows({ entity: 'Hub' }, TENANT_B),
      rows({ entity: 'Hub' }, 'nobody'),
    ]);
    expect(empty).toEqual([EMPTY, EMPTY, EMPTY, EMPTY, EMPTY, EMPTY]);
  });

  it('walks one hop from the named entity, lists what it holds by id and returns the relations among them newest first', async () => {
    const { e } = g;
    expect(
      await readIds([rows({ entity: 'Hub' }), rows({ entity: 'Lone' }), rows({ entity: 'Only' }, SOLO_TENANT)]),
    ).toEqual([ids(aroundHub.entities, aroundHub.relations), ids([e.lone], []), ids([e.solo], [])]);
  });

  it('starts from every entity of the name, lowest id first, inside the asking tenant', async () => {
    const { e } = g;
    const [spokes, firstSpoke, sharedA, sharedB] = await readIds([
      rows({ entity: 'Spoke' }),
      rows({ entity: 'Spoke', limit: 1 }),
      rows({ entity: 'Shared' }),
      rows({ entity: 'Shared' }, TENANT_B),
    ]);
    expect(spokes).toEqual(
      ids(
        [e.hub, e.spoke1, e.spoke2],
        [
          [e.spoke1, e.spoke2],
          [e.hub, e.spoke2],
          [e.hub, e.spoke1],
        ],
      ),
    );
    expect(firstSpoke).toEqual(ids([e.spoke1], [], true));
    expect(sharedA).toEqual(ids([e.hub, e.shared], [[e.shared, e.hub]]));
    expect(sharedB).toEqual(ids([e.sharedB, e.otherB], [[e.sharedB, e.otherB]]));
  });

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

  it('answers empty and not truncated when no start entity shows, though a relation the reader may read touches it', async () => {
    const { e } = g;
    const [secret, secretAtCap, mine, aliceSecret, adminMine, twinFirst, twinBoth, twinUnder, twinUnread] =
      await readIds([
        rows({ entity: 'Secret', reader: MEMBER }),
        rows({ entity: 'Secret', reader: MEMBER, limit: 1 }),
        rows({ entity: 'Mine', reader: MEMBER }),
        rows({ entity: 'Secret', reader: ALICE }),
        rows({ entity: 'Mine', reader: ADMIN }),
        rows({ entity: 'Twin', reader: MEMBER, limit: 1 }),
        rows({ entity: 'Twin', reader: MEMBER, limit: 2 }),
        rows({ entity: 'Twin', reader: MEMBER, limit: 3 }),
        rows({ entity: 'Twin' }),
      ]);
    expect([secret, secretAtCap, mine, aliceSecret, adminMine]).toEqual([EMPTY, EMPTY, EMPTY, EMPTY, EMPTY]);
    // The cap picks among the start entities that show, and a hidden Twin does not fill it.
    expect(twinFirst).toEqual(ids([e.twinOpen], [], true));
    expect(twinBoth).toEqual(ids([e.twinOpen], []));
    expect(twinUnder).toEqual(ids([e.twinOpen], []));
    expect(twinUnread).toEqual(ids([e.twinHeld, e.twinOpen], []));
  });

  it('walks only over what the reader may read, and caps and judges truncated on that', async () => {
    const { e } = g;
    const [memberHub, memberHubUnder, memberHubAtCap, unreadSecret, grantedSecret, adminSecret, aliceMine] =
      await readIds([
        rows({ entity: 'Hub', reader: MEMBER }),
        rows({ entity: 'Hub', reader: MEMBER, limit: 5 }),
        rows({ entity: 'Hub', reader: MEMBER, limit: 4 }),
        rows({ entity: 'Secret' }),
        rows({ entity: 'Secret', reader: GRANTED }),
        rows({ entity: 'Secret', reader: ADMIN }),
        rows({ entity: 'Mine', reader: ALICE }),
      ]);
    const secretEdges: Edge[] = [
      [e.secret, e.mine],
      [e.hub, e.secret],
    ];
    expect(memberHub).toEqual(
      ids(without(aroundHub.entities, e.secret), without(aroundHub.relations, aroundHub.relations[1]!)),
    );
    expect(memberHubUnder).toEqual(memberHub);
    expect(memberHubAtCap).toEqual({ ...memberHub, truncated: true });
    expect(unreadSecret).toEqual(ids([e.hub, e.secret, e.mine], secretEdges));
    expect(grantedSecret).toEqual(ids([e.hub, e.secret], secretEdges.slice(1)));
    expect(adminSecret).toEqual(grantedSecret);
    expect(aliceMine).toEqual(ids([e.mine], []));
  });

  it('joins relations per 400 start entities in order, and lists each 400 ids it holds by id', async () => {
    const { e, many } = g;
    const first = many[0]!;
    const last = many[MANY - 1]!;
    const [oneTail, bothTails, startsOnly, firstBatch, newestOfBulk] = await readIds([
      rows({ entity: 'Many', limit: MANY + 1 }, BULK_TENANT),
      rows({ entity: 'Many', limit: MANY + 2 }, BULK_TENANT),
      rows({ entity: 'Many', limit: MANY }, BULK_TENANT),
      rows({ entity: 'Many', limit: 400 }, BULK_TENANT),
      rows({ limit: 3 }, BULK_TENANT),
    ]);
    // The older relation joins first because its start entity sits in the first 400, so the one id left goes to TailA.
    expect(oneTail).toEqual(ids([...many.slice(0, 400), e.tailA, ...many.slice(400)], [[first, e.tailA]], true));
    expect(bothTails).toEqual(
      ids(
        [...many.slice(0, 400), e.tailA, e.tailB, ...many.slice(400)],
        [
          [last, e.tailB],
          [first, e.tailA],
        ],
      ),
    );
    expect(startsOnly).toEqual(ids(many, [], true));
    expect(firstBatch).toEqual(ids(many.slice(0, 400), [], true));
    expect(newestOfBulk).toEqual(
      ids(
        [last, many[MANY - 2]!, many[MANY - 3]!],
        [
          [last, e.tailB],
          [first, e.tailA],
        ],
        true,
      ),
    );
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

  it('reads the newest limit relations touching the ids across all their 400-id batches, keeping a repeat in its first place', async () => {
    const { e, many } = g;
    const first = many[0]!;
    const last = many[MANY - 1]!;
    const [hub, hubTwo, hubSecret, perBatch, repeated, otherTenant, zero, none] = await edges([
      walk(TENANT_A, { by: 'neighbor', ids: [e.hub], limit: 100 }),
      walk(TENANT_A, { by: 'neighbor', ids: [e.hub], limit: 2 }),
      walk(TENANT_A, { by: 'neighbor', ids: [e.hub, e.secret], limit: 100 }),
      walk(BULK_TENANT, { by: 'neighbor', ids: many, limit: 1 }),
      walk(BULK_TENANT, { by: 'neighbor', ids: [...many.slice(0, 400), e.tailA], limit: 5 }),
      walk(TENANT_B, { by: 'neighbor', ids: [e.hub], limit: 100 }),
      walk(TENANT_A, { by: 'neighbor', ids: [e.hub], limit: 0 }),
      walk(TENANT_A, { by: 'neighbor', ids: [], limit: 100 }),
    ]);
    const hubEdges: Edge[] = [
      [e.shared, e.hub],
      [e.hub, e.secret],
      [e.hub, e.spoke2],
      [e.hub, e.spoke1],
    ];
    expect(hub).toEqual(hubEdges);
    expect(hubTwo).toEqual(hubEdges.slice(0, 2));
    expect(hubSecret).toEqual([
      [e.shared, e.hub],
      [e.secret, e.mine],
      [e.hub, e.secret],
      [e.hub, e.spoke2],
      [e.hub, e.spoke1],
    ]);
    // The limit holds for the whole call: of the two batches' newest relations, the newer TailB one is kept.
    expect(perBatch).toEqual([[last, e.tailB]]);
    expect(repeated).toEqual([[first, e.tailA]]);
    expect([otherTenant, zero, none]).toEqual([[], [], []]);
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

describe('GraphReads.graphDelta', () => {
  it('plans the ops: deletes in id order, then updates and inserts in desired order', async () => {
    const { e, memories } = g;
    const [
      {
        entities: [anchored],
      },
    ] = await answers([walk(TENANT_A, { by: 'entity', ids: [e.anchored] })]);
    const key = {
      entityType: 'policy' as const,
      sourceObject: { type: 'policy' as const, id: anchored!.sourceObjectId! },
    };
    const fresh = { entityType: 'decision' as const, sourceObject: { type: 'decision' as const, id: 9999 } };
    const kept = { ...key, name: anchored!.name, memoryId: anchored!.memoryId };
    const moved = { ...kept, memoryId: memories.team };
    const added = { ...fresh, name: 'New', memoryId: 'mem_gb' };
    const edge = {
      from: key,
      to: fresh,
      relType: 'references' as const,
      memoryId: null,
      sourceObject: fresh.sourceObject,
    };
    const [same, update, inB, nobody] = await answers<GraphOp[]>([
      (r) => r.graphDelta(TENANT_A, { entities: [kept, { ...kept, name: 'Later twin' }, added], relations: [edge] }),
      (r) => r.graphDelta(TENANT_A, { entities: [moved], relations: [] }),
      (r) => r.graphDelta(TENANT_B, { entities: [], relations: [] }),
      (r) => r.graphDelta('nobody', { entities: [added], relations: [] }),
    ]);
    const loose = [e.hub, e.spoke1, e.spoke2, e.secret, e.mine, e.twinHeld, e.twinOpen, e.lone, e.shared];
    const deletes = loose.map((id) => ({ op: 'deleteEntity', id }));
    expect(same).toEqual([...deletes, { op: 'insertEntity', entity: added }, { op: 'insertRelation', relation: edge }]);
    expect(update).toEqual([...deletes, { op: 'updateEntity', id: e.anchored, entity: moved }]);
    expect(inB).toEqual([
      { op: 'deleteEntity', id: e.sharedB },
      { op: 'deleteEntity', id: e.otherB },
    ]);
    expect(nobody).toEqual([{ op: 'insertEntity', entity: added }]);
  });
});
