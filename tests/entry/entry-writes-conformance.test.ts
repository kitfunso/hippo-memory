// EntryWrites answers: the same values, the same errors, the same rows read back
// and the same audit rows, over two tenants with personal, raw, summary and tombstoned rows.
import type { FullContext } from '../_helpers/api-ctx.js';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { rmSync } from 'node:fs';
import { reject } from '../../src/api/index.js';
import { RawAppendOnlyError } from '../../src/base/errors/raw-append-only.js';
import { CHURN_STALE_TAG, type MemoryEntry } from '../../src/base/memory/entry.js';
import { entryAfterOutcome, type AuditEvent, type ScopeReader } from '../../src/entry/store-kit.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import {
  outcomeOf,
  runOnFixture,
  seedTwoTenants,
  TENANT_A,
  TENANT_B,
  type GroupCall,
  type Outcome,
  type SideResult,
  type TwoTenantFixture,
} from '../_helpers/store-conformance.js';
import { apiCtx } from '../_helpers/api-ctx.js';
import { writeEntry } from '../_helpers/root-forms.js';
import { arr, both, forAll, int, pick } from '../_helpers/property.js';
import { sqliteStore } from '../_helpers/env-global-opens.js';
import { makeRoot } from '../_helpers/make-root.js';

const NOW = '2026-03-01T12:00:05.000Z';
const ALICE = 'personal:private:alice';
const BANNED = 'the launch date is march third';
const ACTOR = 'api_key:caller';

/** The columns these writes change, so a row compares to its expected value without the fields the store fills. */
type Row = Pick<
  MemoryEntry,
  | 'id'
  | 'tenantId'
  | 'kind'
  | 'scope'
  | 'content'
  | 'tags'
  | 'strength'
  | 'outcomeScore'
  | 'outcomePositive'
  | 'outcomeNegative'
  | 'supersededBy'
  | 'dagParentId'
  | 'summaryDirty'
  | 'originProject'
  | 'pinned'
>;
type Value = string | string[] | Row[] | void;
type Call = GroupCall<'entryWrites', Value>;
type Side = SideResult<Value>;
interface Seeded {
  readonly note: MemoryEntry;
  readonly personal: MemoryEntry;
  readonly raw: MemoryEntry;
  readonly rawChild: MemoryEntry;
  readonly child: MemoryEntry;
  readonly summary: MemoryEntry;
  readonly churn: MemoryEntry;
  readonly noteB: MemoryEntry;
  readonly rawB: MemoryEntry;
}

let fixture: TwoTenantFixture;
let seeded: Seeded;
let baseline: Side;

async function seed(dir: string): Promise<Seeded> {
  const a = (content: string, extra: Parameters<typeof createMemory>[1] = {}): MemoryEntry =>
    createMemory(content, { tenantId: TENANT_A, ...extra });
  const rows = {
    note: a('deploys go out on tuesdays'),
    personal: a('alice keeps her notes in the blue folder', { scope: ALICE }),
    raw: a('raw slack message about the outage', { kind: 'raw' }),
    churn: a('the build cache lives on the second disk', { tags: [CHURN_STALE_TAG, 'build'] }),
    noteB: createMemory('globex ships on fridays', { tenantId: TENANT_B }),
    rawB: createMemory('globex raw ticket text', { tenantId: TENANT_B, kind: 'raw' }),
  };
  const summary = a('summary of the release process', { dagLevel: 2 });
  // The children go in first, so the summary starts clean.
  const child = a('release notes are drafted on mondays', { dagParentId: summary.id });
  const rawChild = a('raw standup transcript about releases', { kind: 'raw', dagParentId: summary.id });
  for (const entry of [...Object.values(rows), child, rawChild, summary]) writeEntry(dir, entry, { actor: 'cli' });
  const ctx: FullContext = apiCtx(dir, TENANT_A, { subject: 'cli', role: 'admin' });
  await reject(ctx, { value: BANNED, reason: 'wrong date' });
  return { ...rows, summary, child, rawChild };
}

const project = (entries: MemoryEntry[]): Row[] =>
  entries.map((e) => ({
    id: e.id,
    tenantId: e.tenantId,
    kind: e.kind,
    scope: e.scope,
    content: e.content,
    tags: e.tags,
    strength: e.strength,
    outcomeScore: e.outcomeScore,
    outcomePositive: e.outcomePositive,
    outcomeNegative: e.outcomeNegative,
    supersededBy: e.supersededBy,
    dagParentId: e.dagParentId,
    summaryDirty: e.summaryDirty,
    originProject: e.originProject,
    pinned: e.pinned,
  }));

async function conforms(calls: readonly Call[]): Promise<Side> {
  return runOnFixture(fixture, 'entryWrites', calls);
}

/** The audit rows a run added, without the ids and times both sides already matched on. */
const added = (side: Side): Omit<AuditEvent, 'id' | 'ts'>[] =>
  side.audit.slice(baseline.audit.length).map(({ id: _id, ts, ...row }) => {
    expect(ts).toBe(NOW);
    return row;
  });

const readBack =
  (tenantId: string, ...ids: string[]): Call =>
  async (_g, store) =>
    project(await store.entriesByIds(ids, tenantId));
const fresh = (content: string, extra: Parameters<typeof createMemory>[1] = {}): MemoryEntry => ({
  ...createMemory(content, { tenantId: TENANT_A, ...extra }),
  originProject: 'proj',
});
type Reader = Omit<ScopeReader, 'ownScope'>;
const ADMIN: Reader = { role: 'admin' };
const target = (id: string, ownScope: string | null = null, tenantId = TENANT_A, reader: Reader = ADMIN) => ({
  tenantId,
  actor: ACTOR,
  ownScope,
  ...reader,
  id,
});
const outcomeOn =
  (ids: string[], good: boolean): Call =>
  (g) =>
    g.applyOutcome({ tenantId: TENANT_A, actor: ACTOR, ownScope: null, ...ADMIN, ids, good });
const supersede =
  (oldId: string, successor: MemoryEntry): Call =>
  async (g) => {
    await g.supersede({ tenantId: TENANT_A, actor: ACTOR, ownScope: null, ...ADMIN, oldId, successor });
  };
const dirtied = (summary: MemoryEntry) => ({
  tenantId: TENANT_A,
  actor: ACTOR,
  op: 'summary_marked_dirty',
  targetId: summary.id,
  metadata: { dag_level: 2, source: 'E2' },
});
const remembered = (e: MemoryEntry) => ({
  tenantId: e.tenantId,
  actor: ACTOR,
  op: 'remember',
  targetId: e.id,
  metadata: { kind: e.kind, scope: e.scope },
});

beforeAll(async () => {
  fixture = seedTwoTenants();
  seeded = await seed(fixture.dir);
  baseline = await conforms([]);
});

afterAll(() => {
  rmSync(fixture.dir, { recursive: true, force: true });
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(NOW));
});

afterEach(() => {
  vi.useRealTimers();
});

describe('EntryWrites.applyOutcome', () => {
  it('drops the churn-stale tag on a good outcome only, and marks the summary of a child it rewrites', async () => {
    const { churn, child, summary } = seeded;
    const side = await conforms([
      outcomeOn([churn.id], false),
      readBack(TENANT_A, churn.id),
      outcomeOn([churn.id, child.id], true),
      readBack(TENANT_A, churn.id),
    ]);
    // SAFETY: the second and fourth calls read rows back, so each resolved to Row[].
    const tagsAt = (i: number) => (side.outcomes[i] as { value: Row[] }).value[0]?.tags;
    expect([tagsAt(1), tagsAt(3)]).toEqual([[CHURN_STALE_TAG, 'build'], ['build']]);
    expect(added(side).filter((r) => r.op === 'summary_marked_dirty')).toEqual([dirtied(summary)]);
  });

  it('scores an outcome as the store kit scores it for an add-on store, under any loss-aversion ratio', async () => {
    const root = makeRoot('outcome-ratio');
    const rules = both(pick([1.5, 2, 3]), pick([true, false]));
    await forAll(
      159,
      6,
      both(rules, both(pick([1, 2, 3]), int(20, 60))),
      async ([[ratio, good], [halfLifeDays, days]]) => {
        const store = sqliteStore(root, { lossAversionRatio: ratio });
        const at = new Date(Date.parse(NOW) - days * 86_400_000).toISOString();
        const entry = { ...fresh(`a wrong turn ${days}`), emotionalValence: 'negative' as const, halfLifeDays };
        try {
          await store.entryWrites.writeEntry({ entry: { ...entry, created: at, lastRetrieved: at }, actor: ACTOR });
          const [before] = await store.entriesByIds([entry.id], TENANT_A);
          await store.entryWrites.applyOutcome({
            tenantId: TENANT_A,
            actor: ACTOR,
            ownScope: null,
            ...ADMIN,
            ids: [entry.id],
            good,
          });
          const [after] = await store.entriesByIds([entry.id], TENANT_A);
          const kit = before && entryAfterOutcome(before, good, { lossAversionRatio: ratio, now: new Date(NOW) });
          const same = kit !== undefined && after !== undefined && Math.abs(after.strength - kit.strength) < 1e-12;
          expect(same ? 'scored as the kit scores' : 'scored by another rule').toBe('scored as the kit scores');
        } finally {
          await store.close();
        }
      },
    );
  });
});

describe('EntryWrites.supersede', () => {
  it("chains the old row to its successor and marks the old row's summary, then refuses a second supersede", async () => {
    const { child, summary } = seeded;
    const next = fresh('release notes are drafted on tuesdays now');
    const again = fresh('release notes are drafted on fridays');
    const side = await conforms([
      supersede(child.id, next),
      supersede(child.id, again),
      readBack(TENANT_A, child.id, again.id),
    ]);
    expect(side.outcomes.slice(0, 2)).toEqual([
      { value: undefined },
      { error: `ConflictError: Memory ${child.id} already superseded by another writer` },
    ]);
    // SAFETY: the third call reads rows back, so it resolved to Row[].
    expect((side.outcomes[2] as { value: Row[] }).value.map((r) => [r.id, r.supersededBy])).toEqual([
      [child.id, next.id],
    ]);
    expect(added(side)).toEqual([
      dirtied(summary),
      remembered(next),
      { tenantId: TENANT_A, actor: ACTOR, op: 'supersede', targetId: child.id, metadata: { newId: next.id } },
    ]);
  });
});

describe('EntryWrites.archiveRaw', () => {
  it('archives a raw row at the time it returns, with one archive_raw row, and marks its summary', async () => {
    const { rawChild, summary } = seeded;
    const side = await conforms([
      (g) => g.archiveRaw({ ...target(rawChild.id), reason: 'source deleted' }),
      readBack(TENANT_A, rawChild.id),
    ]);
    expect(side.outcomes).toEqual([{ value: NOW }, { value: [] }]);
    expect(added(side)).toEqual([
      {
        tenantId: TENANT_A,
        actor: ACTOR,
        op: 'archive_raw',
        targetId: rawChild.id,
        metadata: { reason: 'source deleted' },
      },
      dirtied(summary),
    ]);
  });
});

describe('EntryWrites.forget', () => {
  it('deletes a row with one forget row and marks its summary', async () => {
    const { child, summary } = seeded;
    const side = await conforms([(g) => g.forget(target(child.id)), readBack(TENANT_A, child.id)]);
    expect(side.outcomes).toEqual([{ value: undefined }, { value: [] }]);
    expect(added(side)).toEqual([
      { tenantId: TENANT_A, actor: ACTOR, op: 'forget', targetId: child.id, metadata: {} },
      dirtied(summary),
    ]);
  });

  it('keeps a raw row, as raw is append-only, and answers a row out of reach as not found', async () => {
    const { raw, personal, noteB } = seeded;
    const forget =
      (id: string, ownScope: string | null = null): Call =>
      (g) =>
        g.forget(target(id, ownScope));
    const side = await conforms([
      forget(raw.id),
      forget(noteB.id),
      forget(personal.id),
      forget(personal.id, ALICE),
      readBack(TENANT_A, raw.id, personal.id),
      // The CLI and dashboard tell this refusal apart by its class, so the store must throw that class.
      (g) =>
        g.forget(target(raw.id)).then(
          () => 'kept',
          (err) => (err instanceof RawAppendOnlyError ? 'RawAppendOnlyError' : String(err)),
        ),
    ]);
    expect(side.outcomes.slice(0, 4)).toEqual([
      { error: 'Error: raw is append-only' },
      { error: `NotFoundError: memory not found: ${noteB.id}` },
      { error: `NotFoundError: memory not found: ${personal.id}` },
      { value: undefined },
    ]);
    // SAFETY: the fifth call reads rows back, so it resolved to Row[].
    expect((side.outcomes[4] as { value: Row[] }).value.map((r) => r.id)).toEqual([raw.id]);
    expect(side.outcomes[5]).toEqual({ value: 'RawAppendOnlyError' });
    expect(added(side).map((r) => [r.op, r.targetId])).toEqual([['forget', personal.id]]);
  });
});

const BOB = 'user:bob';

describe('a write by id from any member key on any rows', () => {
  type Verb = 'forget' | 'archiveRaw' | 'setPinned' | 'supersede';
  const VERBS: readonly Verb[] = ['forget', 'archiveRaw', 'setPinned', 'supersede'];
  const answer = (outcome: Outcome<void>): string => ('error' in outcome ? outcome.error.split(':')[0]! : 'changed');
  const throwAny = (side: Side): void => {
    for (const outcome of side.outcomes) if ('error' in outcome) throw new Error(outcome.error);
  };
  let made = 0;
  const rowFor = (verb: Verb, extra: Parameters<typeof createMemory>[1]): MemoryEntry =>
    fresh(`written row ${made++}`, verb === 'archiveRaw' ? { ...extra, kind: 'raw' } : extra);
  const write = async (g: Parameters<Call>[0], verb: Verb, at: ReturnType<typeof target>): Promise<void> => {
    if (verb === 'archiveRaw') await g.archiveRaw({ ...at, reason: 'r' });
    else if (verb === 'setPinned') await g.setPinned({ ...at, pinned: true });
    else if (verb === 'supersede') await g.supersede({ ...at, oldId: at.id, successor: fresh(`successor ${made++}`) });
    else await g.forget(at);
  };

  it('answers missing on exactly the rows the key may not read, whatever their scope and its grants', async () => {
    const QUARANTINE = 'quarantine:private:slack';
    const MIXED = 'Slack:PRIVATE:Cops';
    const scopes = [
      [null, 'open'],
      ['slack:private:Cops', 'restricted'],
      ['slack:private:Cother', 'restricted'],
      [QUARANTINE, 'restricted'],
      [MIXED, 'restricted'],
      [ALICE, 'personal'],
      ['personal:private:carol', 'personal'],
    ] as const;
    const grantSets = [[], ['slack:private:Cops'], [QUARANTINE, MIXED]];
    const draws = both(arr(both(pick(scopes), pick(VERBS)), 1, 4), both(pick(grantSets), pick([null, ALICE])));
    const side = await conforms([
      async (g) => {
        await forAll(0x1003, 25, draws, async ([rowDraws, [grants, ownScope]]) => {
          const reader: Reader = { role: 'member', grants, owner: BOB };
          for (const [[scope, reach], verb] of rowDraws) {
            const entry = rowFor(verb, { scope, owner: BOB });
            await g.writeEntry({ entry, actor: ACTOR });
            const reads = reach === 'personal' ? scope === ownScope : reach === 'open' || grants.includes(scope!);
            const done = await outcomeOf(() => write(g, verb, target(entry.id, ownScope, TENANT_A, reader)));
            expect({ answer: answer(done), verb, scope }).toEqual({
              answer: reads ? 'changed' : 'NotFoundError',
              verb,
              scope,
            });
          }
        });
      },
    ]);
    throwAny(side);
  });

  it('changes a team row only for the member key that owns it, for any owners', async () => {
    const owners = [BOB, 'user:carol', undefined];
    const side = await conforms([
      async (g) => {
        await forAll(0x1060, 25, arr(both(both(pick(owners), pick(owners)), pick(VERBS)), 1, 4), async (draws) => {
          for (const [[rowOwner, keyOwner], verb] of draws) {
            const entry = rowFor(verb, rowOwner ? { owner: rowOwner } : {});
            await g.writeEntry({ entry, actor: ACTOR });
            const reader: Reader = keyOwner ? { role: 'member', owner: keyOwner } : { role: 'member' };
            const done = await outcomeOf(() => write(g, verb, target(entry.id, null, TENANT_A, reader)));
            const owns = keyOwner !== undefined && rowOwner === keyOwner;
            expect({ answer: answer(done), verb, rowOwner, keyOwner }).toEqual({
              answer: owns ? 'changed' : 'ForbiddenError',
              verb,
              rowOwner,
              keyOwner,
            });
          }
        });
      },
    ]);
    throwAny(side);
  });
});

describe('catalogue rows: a write by id answers every row it may not see alike', () => {
  const writeAs =
    (verb: string, id: string, reader: Reader): Call =>
    async (g) => {
      const at = target(id, null, TENANT_A, reader);
      if (verb === 'archiveRaw') await g.archiveRaw({ ...at, reason: 'r' });
      else if (verb === 'setPinned') await g.setPinned({ ...at, pinned: true });
      else if (verb === 'supersede') await g.supersede({ ...at, oldId: id, successor: fresh(`successor of ${id}`) });
      else await g.forget(at);
    };

  it('type:assert:src/store/sqlite/entries/entry-writes.ts:assertMayChange', async () => {
    const { noteB, rawB, personal } = seeded;
    const restricted = fresh('the ops rota sits in the locked channel', { scope: 'slack:private:Cops', owner: BOB });
    const member: Reader = { role: 'member', owner: BOB };
    const unseen: [string, Reader][] = [
      [noteB.id, ADMIN],
      [rawB.id, ADMIN],
      [personal.id, ADMIN],
      ['mem_missing', ADMIN],
      [noteB.id, member],
      [personal.id, member],
      [restricted.id, member],
      ['mem_missing', member],
    ];
    const verbs = ['forget', 'archiveRaw', 'setPinned', 'supersede'];
    const writes = unseen.flatMap(([id, reader]) => verbs.map((verb) => writeAs(verb, id, reader)));
    const seed: Call = async (g) => {
      await g.writeEntry({ entry: restricted, actor: ACTOR });
    };
    const side = await conforms([seed, ...writes]);
    const expected = unseen.flatMap(([id]) => verbs.map(() => ({ error: `NotFoundError: memory not found: ${id}` })));
    expect(side.outcomes.slice(1)).toEqual(expected);
    expect(added(side).map((row) => row.op)).toEqual(['remember']);
  });
});
