// HippoStore's own methods answer: key lookup, recall's candidate
// search and writes, id and raw reads, continuity, the planning-fallacy read, audit appends, counters and the ledger.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { rmSync } from 'node:fs';
import type { MemoryEntry } from '../../src/base/memory/entry.js';
import { ID_CHUNK } from '../../src/base/util/chunked.js';
import type { JsonValue } from '../../src/base/util/json.js';
import { predictionMirror } from '../../src/base/records/prediction.js';
import type { RecallSearchArgs } from '../../src/base/ports/store/recall-writes.js';
import type { ContinuityKey } from '../../src/base/ports/store/types.js';
import type { PredictionSave } from '../../src/base/ports/store/objects.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import {
  outcomeOf,
  runOnFixture,
  seedTwoTenants,
  TENANT_A,
  TENANT_B,
  type GroupCall,
  type TwoTenantFixture,
  valueAt,
} from '../_helpers/store-conformance.js';
import { writeEntry } from '../_helpers/root-forms.js';
import { arr, both, forAll, int, map, pick } from '../_helpers/property.js';
import { evalNow } from '../../src/infra/eval-switches.js';

const START = Date.parse('2026-03-01T12:00:00.000Z');
const ALICE = 'personal:private:alice';
const KEY: ContinuityKey = { owner: 'alice', project: ['proj'] };
const SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const LETTERS = 'abcdefgh';
const SPOTS = [
  { term: (c: string) => `${c}_`, near: (c: string, d: string) => `${c}${d}` },
  { term: (c: string) => `_${c}`, near: (c: string, d: string) => `${d}${c}` },
  { term: () => '__', near: (c: string, d: string) => `${c}${d}` },
];

let fixture: TwoTenantFixture;
const rows: Record<string, MemoryEntry> = {};

function seedRow(name: string, content: string, over: Partial<MemoryEntry> = {}, at = 0): void {
  const created = new Date(Date.parse('2026-02-01T00:00:00.000Z') + at * 60_000).toISOString();
  const row = { ...createMemory(content, { tenantId: TENANT_A }), originProject: 'proj', created, ...over };
  writeEntry(fixture.dir, row, { actor: 'cli' });
  rows[name] = row;
}

function seed(): void {
  seedRow('pipeline', 'the deploy pipeline runs nightly', { tags: ['ci'] }, 1);
  seedRow('main', 'deploys go out from main after review', {}, 2);
  seedRow('deployTwice', 'deploy early, deploy often, deploy small', {}, 3);
  seedRow('cache', 'the cache lives in redis', {}, 4);
  seedRow('team', 'the deploy key sits in the ops vault', { scope: 'team:ops' }, 5);
  seedRow('mine', 'my deploy alias is dpl', { scope: ALICE }, 6);
  seedRow('old', 'deploys went out on fridays', { supersededBy: 'mem_newer' }, 7);
  seedRow('raw1', 'raw: standup said the deploy slipped', { kind: 'raw', sourceSessionId: 's1' }, 8);
  seedRow('raw2', 'raw: standup in the other project', { kind: 'raw', originProject: 'other' }, 9);
  seedRow('raw3', 'raw: a user-global note', { kind: 'raw', originProject: '' }, 10);
  seedRow('rawB', 'raw: tenant b standup', { kind: 'raw', tenantId: TENANT_B }, 11);
  seedRow('b', 'tenant b deploy notes', { tenantId: TENANT_B }, 12);
}

beforeAll(() => {
  fixture = seedTwoTenants();
  seed();
});

afterAll(() => rmSync(fixture.dir, { recursive: true, force: true }));

beforeEach(() => vi.useFakeTimers({ toFake: ['Date'] }));

afterEach(() => vi.useRealTimers());

/** Each call one second after the one before. */
async function conforms(calls: readonly GroupCall<'base', unknown>[]) {
  const timed = calls.map((call, i): GroupCall<'base', unknown> => (store, same) => {
    vi.setSystemTime(START + i * 1000);
    return call(store, same);
  });
  return runOnFixture(fixture, 'base', timed);
}

const search = (over: Partial<RecallSearchArgs> = {}): RecallSearchArgs => ({
  limit: 20,
  tenantId: TENANT_A,
  explicitScopeMode: 'exact',
  includeSuperseded: false,
  ownScope: undefined,
  ...over,
});
const contents = (entries: readonly MemoryEntry[]) => entries.map((e) => e.content);
const withBigInts = (text: string): Record<string, JsonValue | bigint> =>
  JSON.parse(text, (key, value) => (key.startsWith('b') ? BigInt(value) : value));
const id = (name: string): string => rows[name]!.id;

describe('HippoStore base reads', () => {
  it('finds keys, searches recall candidates by tier and scope, and reads ids and raw rows', async () => {
    const { keys } = fixture;
    const { outcomes } = await conforms([
      (s) => s.findApiKey(keys.adminA),
      (s) => s.findApiKey(keys.revokedA),
      (s) => s.findApiKey('key_nope'),
      (s) => s.searchRecallEntries('deploy', search()).then(contents),
      (s) => s.searchRecallEntries('deploy', search({ ownScope: ALICE })).then(contents),
      (s) => s.searchRecallEntries('deploy', search({ requestedScope: 'team:ops' })).then(contents),
      (s) =>
        s
          .searchRecallEntries('deploy', search({ requestedScope: 'team:ops', explicitScopeMode: 'additive' }))
          .then(contents),
      (s) => s.searchRecallEntries('deploy', search({ includeSuperseded: true, limit: 2 })).then(contents),
      (s) => s.searchRecallEntries('ploy', search()).then(contents),
      (s) => s.searchRecallEntries('zzz nothing', search({ limit: 3 })).then(contents),
      (s) => s.searchRecallEntries('deploy', search({ originProjects: ['other'] })).then(contents),
      (s) => s.searchRecallEntries('deploy', search({ tenantId: TENANT_B })).then(contents),
      (s) => s.entriesByIds([id('cache'), id('pipeline'), 'mem_none', id('b'), id('pipeline')], TENANT_A),
      (s) => s.freshRawEntries(10, TENANT_A, undefined, null).then(contents),
      (s) => s.freshRawEntries(10, TENANT_A, 's1', null).then(contents),
      (s) => s.freshRawEntries(10, TENANT_A, undefined, ['proj']).then(contents),
      (s) => s.freshRawEntries(1, TENANT_B, undefined, null).then(contents),
      (s) =>
        s.activeGoals({ tenantId: TENANT_A, sessionId: 'none' }).then((a) => ({ ...a, policies: [...a.policies] })),
    ]);
    expect(outcomes.slice(0, 3).map((o) => 'value' in o && o.value !== null)).toEqual([true, true, false]);
    expect(outcomes[3]).toMatchObject({ value: expect.arrayContaining(['the deploy pipeline runs nightly']) });
    expect(outcomes[12]).toMatchObject({ value: [{ id: id('pipeline') }, { id: id('cache') }] });
    expect(outcomes[13]).toEqual({
      value: ['raw: a user-global note', 'raw: standup in the other project', 'raw: standup said the deploy slipped'],
    });
    expect(outcomes[15]).toEqual({ value: ['raw: a user-global note', 'raw: standup said the deploy slipped'] });
  });
});

describe('HippoStore by-id read', () => {
  it('reads every id of a list longer than one SQL chunk, in the by-id order', async () => {
    const gap = Array.from({ length: ID_CHUNK }, (_, i) => `mem_gap_${i}`);
    const { outcomes } = await conforms([
      (s) => s.entriesByIds([...gap, id('cache'), id('pipeline')], TENANT_A).then((found) => found.map((e) => e.id)),
    ]);
    expect(outcomes[0]).toEqual({ value: [id('pipeline'), id('cache')] });
  });

  it('returns each tenant row a list of any length names, once, in the by-id order', async () => {
    const named = ['pipeline', 'main', 'cache', 'team', 'old', 'raw1', 'b'] as const;
    const placed = arr(both(pick(named), int(0, 3 * ID_CHUNK)), 0, 4);
    const lists = map(both(int(0, 3 * ID_CHUNK), placed), ([gaps, names]) => {
      const list = Array.from({ length: gaps }, (_, i) => `mem_gap_${i}`);
      for (const [name, at] of names) list.splice(at, 0, name);
      return list;
    });
    const { outcomes } = await conforms([
      (s) =>
        forAll(0x1035, 12, lists, async (list) => {
          const found = await s.entriesByIds(
            list.map((item) => rows[item]?.id ?? item),
            TENANT_A,
          );
          const kept = named.filter((name) => list.includes(name) && rows[name]!.tenantId === TENANT_A);
          expect(found.map((e) => e.id)).toEqual(kept.map(id));
        }),
    ]);
    for (const outcome of outcomes) if ('error' in outcome) throw new Error(outcome.error);
  });
});

describe('HippoStore continuity', () => {
  it('reads the keyed snapshot with its session handoff and newest events, oldest first', async () => {
    const { outcomes } = await conforms([
      (s) =>
        s.sessions.save(
          TENANT_A,
          'snapshot',
          { task: 'ship', summary: 'half', nextStep: 'merge', sessionId: 's1' },
          KEY,
        ),
      (s) =>
        s.sessions.save(TENANT_A, 'handoff', { handoff: { version: 1, sessionId: 's1', summary: 'carry on' } }, KEY),
      (s) =>
        s.sessions.save(
          TENANT_A,
          'handoff',
          { handoff: { version: 1, sessionId: 's1', summary: 'carry on again' } },
          KEY,
        ),
      (s) => s.sessions.save(TENANT_A, 'event', { sessionId: 's1', eventType: 'note', content: 'one' }),
      (s) => s.sessions.save(TENANT_A, 'event', { sessionId: 's1', eventType: 'note', content: 'two' }),
      (s) => s.sessions.save(TENANT_A, 'event', { sessionId: 's1', eventType: 'note', content: 'three' }),
      (s) => s.sessions.save(TENANT_A, 'event', { sessionId: 's2', eventType: 'note', content: 'other session' }),
      (s) => s.continuity(TENANT_A, 2, KEY),
      (s) => s.continuity(TENANT_A, 8, null),
      (s) => s.continuity(TENANT_A, 8, { owner: 'bob', project: ['proj'] }),
      (s) => s.continuity(TENANT_A, 8, { owner: '', project: ['proj'] }),
      (s) => s.continuity(TENANT_B, 8, null),
    ]);
    expect(outcomes[7]).toMatchObject({
      value: {
        activeSnapshot: { task: 'ship' },
        sessionHandoff: { summary: 'carry on again' },
        recentSessionEvents: [{ content: 'two' }, { content: 'three' }],
      },
    });
    expect(outcomes[11]).toEqual({ value: { activeSnapshot: null, sessionHandoff: null, recentSessionEvents: [] } });
  });
});

describe('HippoStore base writes', () => {
  const claim = (classTag: string, tenantId = TENANT_A): PredictionSave => {
    const opts = { classTag, claimText: `the ${classTag} lands on time`, estimateValue: 2, estimateUnit: 'days' };
    return { ...opts, mirror: predictionMirror(tenantId, opts, 30, evalNow()), actor: 'cli' };
  };

  it('resolves a claim to its class baserate, appends audit rows, finishes a recall and counts it', async () => {
    const saves = [claim('deploy-work'), claim('deploy-work'), claim('cache-work')];
    const { outcomes, audit } = await conforms([
      ...saves.map(
        (save): GroupCall<'base', unknown> =>
          (s) =>
            s.objects.saveObject(TENANT_A, 'prediction', save),
      ),
      (s) => s.objects.closeObject(TENANT_A, 'prediction', 1, { closureState: 'closed', actualValue: 4, actor: 'cli' }),
      (s) => s.objects.closeObject(TENANT_A, 'prediction', 2, { closureState: 'closed', actualValue: 3, actor: 'cli' }),
      (s) => s.planningFallacyEvidence(TENANT_A, ['deploy', 'work']),
      (s) => s.planningFallacyEvidence(TENANT_A, ['work']),
      (s) => s.planningFallacyEvidence(TENANT_A, ['nothing']),
      (s) => s.planningFallacyEvidence(TENANT_B, ['deploy', 'work']),
      (s) =>
        s.appendAuditEvents([
          { tenantId: TENANT_A, actor: 'cli', op: 'recall', metadata: { n: 1 } },
          { tenantId: TENANT_B, actor: 'cli', op: 'recall', targetId: id('b') },
        ]),
      (s) => s.appendAuditEvents([]),
      (s) =>
        s.finishRecall({
          goalLog: [],
          audit: [{ tenantId: TENANT_A, actor: 'api_key:caller', op: 'recall', metadata: { results: 2 } }],
          trace: {
            tenantId: TENANT_A,
            sessionId: 's1',
            pipeline: 'api',
            query: 'deploy',
            results: [{ memoryId: id('main'), score: 0.5 }],
          },
          strengthen: {
            ids: [id('main'), id('main'), id('b')],
            opts: { tenantId: TENANT_A, recallBoostAblated: false },
          },
        }),
      (s) =>
        s
          .entriesByIds([id('main'), id('cache')], TENANT_A)
          .then((found) => found.map((e) => [e.retrievalCount, e.strength, e.lastRetrieved])),
      (s) => s.entriesByIds([id('b')], TENANT_B).then((found) => found.map((e) => e.retrievalCount)),
      (s) => s.bumpRecallStats(2),
      (s) => s.reports.stats().then((stats) => stats.total_recalled),
      (s) =>
        s.recordTokens({
          tenantId: TENANT_A,
          sessionId: 's1',
          surface: 'hook',
          event: 'inject',
          items: 3,
          tokens: 120,
        }),
      (s) =>
        s.recordTokens({
          tenantId: TENANT_A,
          sessionId: 's1',
          surface: 'hook',
          event: 'skip',
          items: 0,
          tokens: 80,
          hash: 'h1',
        }),
      (s) => s.reports.tokenUse(TENANT_A, new Date(START).toISOString()),
      (s) => s.reports.tokenUse(TENANT_B, new Date(START).toISOString()),
    ]);
    expect(outcomes[5]).toMatchObject({
      value: { classTag: 'deploy-work', tiebreak: false, baserate: { nClosed: 2 } },
    });
    expect(outcomes[7]).toEqual({ value: { classTag: null, tiebreak: false, baserate: null } });
    // A repeated id moves once, and an id of another tenant than the strengthen names does not move.
    const strengthened = valueAt<[number, number, string][]>(outcomes, 12);
    expect(strengthened.map(([count]) => count)).toEqual([1, 0]);
    expect(strengthened[0]?.[2]).toBe(new Date(START + 11_000).toISOString());
    expect(outcomes[13]).toEqual({ value: [0] });
    expect(outcomes[15]).toEqual({ value: 2 });
    expect(audit.filter((row) => row.op === 'recall').map((row) => row.tenantId)).toEqual([
      TENANT_A,
      TENANT_B,
      TENANT_A,
    ]);
  });
});

describe('HippoStore audit metadata', () => {
  it('stores each bigint in audit metadata as its decimal text, in a write of one row or many', async () => {
    let run = 0;
    const { outcomes } = await conforms([
      (s) =>
        forAll(
          124,
          6,
          both(both(int(0, 9), arr(both(pick([true, false]), int(0, 9)), 0, 2)), int(1, 3)),
          async ([[first, others], rows]) => {
            const values = [[true, first] as const, ...others];
            const text = `{${values.map(([big, k], i) => (big ? `"b${i}":"${SAFE + BigInt(k)}"` : `"v${i}":${k}`)).join(',')}}`;
            const actor = `cli-big-${run++}`;
            const written = await outcomeOf(() =>
              s.appendAuditEvents(
                Array.from({ length: rows }, (_, i) => ({
                  tenantId: TENANT_A,
                  actor,
                  op: 'remember' as const,
                  targetId: `big-${i}`,
                  metadata: withBigInts(text),
                })),
              ),
            );
            if ('error' in written && !written.error.includes('BigInt')) throw new Error(written.error);
            const stored = (await s.auditLog.listAuditEvents({ tenantId: TENANT_A, actor })).map((row) =>
              JSON.stringify(row.metadata),
            );
            const kept = 'value' in written && stored.length === rows && stored.every((json) => json === text);
            expect(kept ? 'stored with bigints as text' : 'a bigint broke the audit write').toBe(
              'stored with bigints as text',
            );
          },
        ),
    ]);
    for (const outcome of outcomes) if ('error' in outcome) throw new Error(outcome.error);
  });
});

describe('HippoStore recall search terms', () => {
  it('a short search term with an underscore matches only the rows that hold it as written', async () => {
    let run = 0;
    const { outcomes } = await conforms([
      (s) =>
        forAll(
          129,
          8,
          both(both(pick(SPOTS), int(0, 6)), both(int(1, 3), int(1, 3))),
          async ([[spot, at], [hits, misses]]) => {
            const tenantId = `like-tenant-${run++}`;
            const [c, d] = [LETTERS.charAt(at), LETTERS.charAt(at + 1)];
            const term = spot.term(c);
            const texts = [
              ...Array.from({ length: hits }, (_, i) => `zz${term}zz ${i}`),
              ...Array.from({ length: misses }, (_, i) => `zz${spot.near(c, d)}zz ${i}`),
            ];
            for (const text of texts) {
              await s.entryWrites.writeEntry({ entry: createMemory(text, { tenantId }), actor: 'cli' });
            }
            const found = contents(await s.searchRecallEntries(term, search({ tenantId })));
            const literal = found.length === hits && found.every((content) => content.includes(term));
            expect(literal ? 'only literal matches' : 'a wildcard matched').toBe('only literal matches');
          },
        ),
    ]);
    for (const outcome of outcomes) if ('error' in outcome) throw new Error(outcome.error);
  });
});
