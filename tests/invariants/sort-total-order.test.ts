import { describe, expect, it } from 'vitest';
import { byBytes, byIdOrder, oldestFirst } from '../../src/store/rules/order.js';
import { sourceFunction } from '../_helpers/source-function.js';
import { orderViolations, product, SIX_OF_THREE_KEYS, SIX_OF_TWO_KEYS } from '../_helpers/total-order.js';

const CREATED = ['2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.001Z', '2026-01-02T00:00:00.000Z'];
const IDS = ['m1', 'm1x', 'm2'];
const CONTENTS = ['', 'a', 'a\u{10000}'];
const STAMPS = ['2026-01-01T00:00:00Z', '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00Z'];
const NUMBERS = [1, 2, 10];

type Dated = { created: string; id: string };
type Keyed = { created: string; content: string; id: string };
type Positioned = { at: { at: string; id: string } };
type Relation = { created_at: string; id: number };
type Stamped = { ts: string; id: number };
type Order<T> = (a: T, b: T) => number;
type Tuple = readonly number[];

const dated = ([c, i]: Tuple): Dated => ({ created: CREATED[c!]!, id: IDS[i!]! });
const keyed = ([c, k, i]: Tuple): Keyed => ({ created: CREATED[c!]!, content: CONTENTS[k!]!, id: IDS[i!]! });
const positioned = ([c, i]: Tuple): Positioned => ({ at: { at: CREATED[c!]!, id: IDS[i!]! } });
const relation = ([c, i]: Tuple): Relation => ({ created_at: CREATED[c!]!, id: NUMBERS[i!]! });
const stamped = ([t, i]: Tuple): Stamped => ({ ts: STAMPS[t!]!, id: NUMBERS[i!]! });
const show = <T>(item: T): string => JSON.stringify(item);

function twoKeys<T extends object>(compare: Order<T>, make: (tuple: Tuple) => T): string[] {
  return orderViolations(compare, product([3, 3]).map(make), SIX_OF_TWO_KEYS.map(make), show);
}

function threeKeys<T extends object>(compare: Order<T>, make: (tuple: Tuple) => T): string[] {
  return orderViolations(compare, product([3, 3, 3]).map(make), SIX_OF_THREE_KEYS.map(make), show);
}

const SLEEP_SCANS = 'src/store/sqlite/consolidation/sleep-scans.ts';
const GRAPH_READS = 'src/store/sqlite/graph/graph-reads.ts';
const CANDIDATES = 'src/store/sqlite/recall/candidates.ts';
const CONFORMANCE = 'src/entry/store-conformance.ts';

function newestPosition(): Order<Positioned> {
  const newestFirst = sourceFunction<Order<Positioned['at']>>(CANDIDATES, 'newestFirst');
  return (a, b) => newestFirst(a.at, b.at);
}

const CASES = {
  'sort:src/store/sqlite/entries/entry-mentions.ts:ftsMentionRows#1': () => twoKeys(oldestFirst, dated),
  'sort:src/store/sqlite/recall/candidates.ts:listAmbientCandidates#1': () => twoKeys(oldestFirst, dated),
  'sort:src/store/sqlite/entries/entry-reads.ts:readEntriesInIdOrder#1': () => threeKeys(byIdOrder, keyed),
  'sort:src/store/sqlite/consolidation/sleep-scans.ts:listDuplicateCandidates#1': () =>
    twoKeys(sourceFunction<Order<Dated>>(SLEEP_SCANS, 'byCreatedThenId'), dated),
  'sort:src/store/sqlite/graph/graph-reads.ts:listNeighborRelations#1': () =>
    twoKeys(sourceFunction<Order<Relation>>(GRAPH_READS, 'newestFirst'), relation),
  'sort:src/store/sqlite/recall/candidates.ts:newestDrifted#1': () => twoKeys(newestPosition(), positioned),
  'sort:src/store/sqlite/recall/candidates.ts:readByInstant#1': () => twoKeys(newestPosition(), positioned),
  'sort:src/entry/store-conformance.ts:ownRowsOf#1': () =>
    twoKeys(sourceFunction<Order<Stamped>>(CONFORMANCE, 'newestFirst'), stamped),
} satisfies Record<string, () => string[]>;

describe('every sort comparator in src/store and src/entry is a total order on its grid', () => {
  for (const [key, violations] of Object.entries(CASES)) {
    it(key, () => {
      expect(violations()).toEqual([]);
    });
  }
});

describe('the checker rejects a comparator that is not a total order', () => {
  const byCreatedOnly: Order<Dated> = (a, b) => (a.created < b.created ? -1 : a.created > b.created ? 1 : 0);
  const aroundTheIds: Order<Dated> = (a, b) =>
    a.id === b.id ? 0 : (IDS.indexOf(b.id) - IDS.indexOf(a.id) + 3) % 3 === 1 ? -1 : 1;

  it('when two different rows compare equal', () => {
    expect(twoKeys(byCreatedOnly, dated).join('\n')).toContain('compare equal');
  });

  it('when three rows form a cycle', () => {
    const three = product([3]).map(([i]) => dated([0, i!]));
    expect(orderViolations(aroundTheIds, three, three, show).join('\n')).toContain('yet not');
  });

  it('when it answers 1 both ways', () => {
    const always = (): number => 1;
    expect(twoKeys(always, dated).join('\n')).toContain('reversed 1');
  });
});

describe('the bounds the catalogue states for these grids', () => {
  it('byBytes compares two different lone surrogates equal, so the grid holds well-formed text', () => {
    expect(byBytes('\ud800', '\udc00')).toBe(0);
  });

  it('byCreatedThenId answers 1 both ways for two rows that share created and id, so the grid holds rows with different ids', () => {
    const byCreatedThenId = sourceFunction<Order<Dated>>(SLEEP_SCANS, 'byCreatedThenId');
    const row = { created: CREATED[0]!, id: IDS[0]! };
    expect([byCreatedThenId(row, { ...row }), byCreatedThenId({ ...row }, row)]).toEqual([1, 1]);
  });
});
