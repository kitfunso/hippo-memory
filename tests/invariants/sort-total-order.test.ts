import { describe, expect, it } from 'vitest';
import { sortsIn } from '../../scripts/invariants/sort.mjs';
import { byBytes } from '../../src/store/rules/order.js';
import { makeRoot } from '../_helpers/make-root.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { loadAllEntries, writeEntry } from '../_helpers/root-forms.js';
import { sourceExpression } from '../_helpers/source-function.js';
import {
  diagonalViolations,
  orderViolations,
  product,
  SIX_OF_THREE_KEYS,
  SIX_OF_TWO_KEYS,
} from '../_helpers/total-order.js';

const CREATED = ['2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.001Z', '2026-01-02T00:00:00.000Z'];
const IDS = ['m1', 'm1x', 'm2'];
const CONTENTS = ['', 'a', 'a\u{10000}'];
const STAMPS = ['2026-01-01T00:00:00Z', '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00Z'];
const NUMBERS = [1, 2, 10];
const SCORES = [-7.25, -1.5, 0];

type Dated = { created: string; id: string };
type MaybeDated = { created: string; id: string | null };
type Keyed = { created: string; content: string; id: string };
type Positioned = { at: { at: string; id: string } };
type Relation = { created_at: string; id: number };
type Stamped = { ts: string; id: number };
type Picked = { top_ord: number };
type Scored = { score: number; rowid: number };
type KeyColumn = { pk: number };
type Levelled = { dagLevel: number; created: string; id: string };
type Said = { turnsFromEnd: number; reverses: number; index: number };
type Order<T> = (a: T, b: T) => number;
type Tuple = readonly number[];

const dated = ([c, i]: Tuple): Dated => ({ created: CREATED[c!]!, id: IDS[i!]! });
const nullFirstId = ([c, i]: Tuple): MaybeDated => ({ created: CREATED[c!]!, id: i === 0 ? null : IDS[i!]! });
const keyed = ([c, k, i]: Tuple): Keyed => ({ created: CREATED[c!]!, content: CONTENTS[k!]!, id: IDS[i!]! });
const positioned = ([c, i]: Tuple): Positioned => ({ at: { at: CREATED[c!]!, id: IDS[i!]! } });
const relation = ([c, i]: Tuple): Relation => ({ created_at: CREATED[c!]!, id: NUMBERS[i!]! });
const stamped = ([t, i]: Tuple): Stamped => ({ ts: STAMPS[t!]!, id: NUMBERS[i!]! });
const picked = ([o]: Tuple): Picked => ({ top_ord: NUMBERS[o!]! });
const levelled = ([l, c, i]: Tuple): Levelled => ({ dagLevel: NUMBERS[l!]!, created: CREATED[c!]!, id: IDS[i!]! });
const keyColumn = ([p]: Tuple): KeyColumn => ({ pk: NUMBERS[p!]! });
const scored = ([s, r]: Tuple): Scored => ({ score: SCORES[s!]!, rowid: NUMBERS[r!]! });
const said = ([t, r, i]: Tuple): Said => ({ turnsFromEnd: NUMBERS[t!]!, reverses: r!, index: NUMBERS[i!]! });
const show = <T>(item: T): string => JSON.stringify(item);

function distinctRows<T>(
  compare: Order<T>,
  make: (tuple: Tuple) => T,
  sizes: number[],
  six: readonly Tuple[],
): string[] {
  return orderViolations(compare, product(sizes).map(make), six.map(make), show);
}

function everyRow<T>(compare: Order<T>, make: (tuple: Tuple) => T, sizes: number[], six: readonly Tuple[]): string[] {
  const grid = product(sizes).map(make);
  return [...diagonalViolations(compare, grid, show), ...orderViolations(compare, grid, six.map(make), show)];
}

function withNullIds(compare: Order<MaybeDated>): string[] {
  const late = product(TWO)
    .map(nullFirstId)
    .filter((row) => row.id !== null && compare({ ...row, id: null }, row) >= 0)
    .map((row) => `${show({ ...row, id: null })} does not sort before ${show(row)}`);
  return [...everyRow(compare, nullFirstId, TWO, SIX_OF_TWO_KEYS), ...late];
}

const SLEEP_SCANS = 'src/store/sqlite/consolidation/sleep-scans.ts';
const GRAPH_READS = 'src/store/sqlite/graph/graph-reads.ts';
const CANDIDATES = 'src/store/sqlite/recall/candidates.ts';
const CONFORMANCE = 'src/entry/store-conformance.ts';
const ENTRY_MENTIONS = 'src/store/sqlite/entries/entry-mentions.ts';
const ENTRY_READS = 'src/store/sqlite/entries/entry-reads.ts';
const SEARCH_ROWS = 'src/store/sqlite/recall/search-rows.ts';
const FTS_PHRASE = 'src/store/sqlite/recall/fts-phrase.ts';
const CONFLICTS = 'src/store/sqlite/review/conflicts.ts';
const CAPTURES = 'src/store/sqlite/capture/captures.ts';
const PERSON = 'src/store/sqlite/maintenance/person.ts';
const PUT_BACK = 'src/store/sqlite/maintenance/put-back-notes.ts';

const SITES = new Map(
  [
    ENTRY_MENTIONS,
    ENTRY_READS,
    SLEEP_SCANS,
    GRAPH_READS,
    CANDIDATES,
    CONFORMANCE,
    SEARCH_ROWS,
    FTS_PHRASE,
    CONFLICTS,
    CAPTURES,
    PERSON,
    PUT_BACK,
  ]
    .flatMap(sortsIn)
    .map((site) => [site.key, site]),
);

async function comparatorAt<T>(key: string, argument: string): Promise<Order<T>> {
  const site = SITES.get(key);
  expect(site?.argument).toBe(argument);
  return sourceExpression<Order<T>>({
    file: site!.file,
    argument: site!.argument!,
    local: site!.local,
    unsupported: site!.unsupported,
  });
}

function defaultOrderAt(key: string): Order<string> {
  const site = SITES.get(key);
  expect([site?.text, site?.argument, site?.local]).toEqual(['sort((default string order))', undefined, []]);
  return (a, b) => {
    if (a === b) return 0;
    const first = [a, b].sort()[0];
    if (first !== [b, a].sort()[0]) return 0;
    return first === a ? -1 : 1;
  };
}

const REF_IDS = ['', 'm1', 'm1x', 'a\u{10000}', '\ud800', '\udc00'];
const refId = ([i]: Tuple): string => REF_IDS[i!]!;
const TARGET_IDS = [null, 'null', '', 'm1', 'm1x', 'a\u{10000}', '\ud800', '\udc00'];
const targetId = ([i]: Tuple): string | null => TARGET_IDS[i!] ?? null;

const ONE = [3];
const TWO = [3, 3];
const THREE = [3, 3, 3];

const CASES = {
  'sort:src/store/sqlite/entries/entry-mentions.ts:ftsMentionRows#1': async (key: string) =>
    everyRow(await comparatorAt<Dated>(key, 'oldestFirst'), dated, TWO, SIX_OF_TWO_KEYS),
  'sort:src/store/sqlite/recall/candidates.ts:listAmbientCandidates#1': async (key: string) =>
    everyRow(await comparatorAt<Dated>(key, 'oldestFirst'), dated, TWO, SIX_OF_TWO_KEYS),
  'sort:src/store/sqlite/entries/entry-reads.ts:readEntriesInIdOrder#1': async (key: string) =>
    everyRow(await comparatorAt<Keyed>(key, 'byIdOrder'), keyed, THREE, SIX_OF_THREE_KEYS),
  'sort:src/store/sqlite/graph/graph-reads.ts:listNeighborRelations#1': async (key: string) =>
    everyRow(await comparatorAt<Relation>(key, 'newestFirst'), relation, TWO, SIX_OF_TWO_KEYS),
  'sort:src/store/sqlite/recall/candidates.ts:newestDrifted#1': async (key: string) =>
    everyRow(
      await comparatorAt<Positioned>(key, '(a, b) => newestFirst(a.at, b.at)'),
      positioned,
      TWO,
      SIX_OF_TWO_KEYS,
    ),
  'sort:src/store/sqlite/recall/candidates.ts:readByInstant#1': async (key: string) =>
    everyRow(
      await comparatorAt<Positioned>(key, '(a, b) => newestFirst(a.at, b.at)'),
      positioned,
      TWO,
      SIX_OF_TWO_KEYS,
    ),
  'sort:src/entry/store-conformance.ts:ownRowsOf#1': async (key: string) =>
    everyRow(await comparatorAt<Stamped>(key, 'newestFirst'), stamped, TWO, SIX_OF_TWO_KEYS),
  'sort:src/store/sqlite/recall/search-rows.ts:topAnswer#1': async (key: string) =>
    everyRow(await comparatorAt<Picked>(key, 'byPickOrder'), picked, ONE, product(ONE)),
  'sort:src/store/sqlite/recall/fts-phrase.ts:lowestScores#1': async (key: string) =>
    everyRow(await comparatorAt<Scored>(key, 'byScoreThenRowid'), scored, TWO, SIX_OF_TWO_KEYS),
  'sort:src/store/sqlite/capture/captures.ts:saidRanks#1': async (key: string) =>
    everyRow(await comparatorAt<Said>(key, 'bySaidOrder'), said, THREE, SIX_OF_THREE_KEYS),
  'sort:src/store/sqlite/maintenance/person.ts:tablesOf#1': async (key: string) =>
    everyRow(await comparatorAt<KeyColumn>(key, '(a, b) => a.pk - b.pk'), keyColumn, ONE, product(ONE)),
  'sort:src/store/sqlite/maintenance/put-back-notes.ts:holdersOf#1': async (key: string) =>
    everyRow(
      await comparatorAt<Levelled>(key, '(a, b) => b.dagLevel - a.dagLevel || oldestFirst(b, a)'),
      levelled,
      THREE,
      SIX_OF_THREE_KEYS,
    ),
} satisfies Record<string, (key: string) => Promise<string[]>>;

describe('every sort comparator in src/store and src/entry is a total order on its grid', () => {
  for (const [key, violations] of Object.entries(CASES)) {
    it(key, async () => {
      expect(await violations(key)).toEqual([]);
    });
  }

  it('sort:src/store/sqlite/review/conflicts.ts:rebuildConflictsWithJson#1', ({ task }) => {
    expect(everyRow(defaultOrderAt(task.name), refId, [6], product([6]))).toEqual([]);
  });

  it('sort:src/entry/store-conformance.ts:sortedTargetsOf#1', async ({ task }) => {
    const compare = await comparatorAt<string | null>(task.name, 'nullFirstThenId');
    const late = TARGET_IDS.filter((id) => id !== null && compare(null, id) >= 0).map((id) => `null after ${id}`);
    expect([...everyRow(compare, targetId, [TARGET_IDS.length], product([6])), ...late]).toEqual([]);
    const sortedTargetsOf = await sourceExpression<(rows: readonly { targetId: string | null }[]) => string>({
      file: CONFORMANCE,
      argument: 'sortedTargetsOf',
      local: [],
      unsupported: undefined,
    });
    const steps: (string | null)[][] = [
      [null, 'null'],
      ['null', null],
    ];
    const [first, second] = steps.map((ids) => sortedTargetsOf(ids.map((id) => ({ targetId: id }))));
    expect([first, second]).toEqual(['[null,"null"]', '[null,"null"]']);
  });

  it('sort:src/store/sqlite/consolidation/sleep-scans.ts:listDuplicateCandidates#1', async ({ task }) => {
    const compare = await comparatorAt<MaybeDated>(task.name, 'byCreatedThenId');
    expect([...everyRow(compare, dated, TWO, SIX_OF_TWO_KEYS), ...withNullIds(compare)]).toEqual([]);
  });
});

describe('the checker rejects a comparator that is not a total order', () => {
  const byCreatedOnly: Order<Dated> = (a, b) => (a.created < b.created ? -1 : a.created > b.created ? 1 : 0);
  const aroundTheIds: Order<Dated> = (a, b) =>
    a.id === b.id ? 0 : (IDS.indexOf(b.id) - IDS.indexOf(a.id) + 3) % 3 === 1 ? -1 : 1;

  it('when two different rows compare equal', () => {
    expect(distinctRows(byCreatedOnly, dated, TWO, SIX_OF_TWO_KEYS).join('\n')).toContain('compare equal');
  });

  it('when three rows form a cycle', () => {
    const three = product([3]).map(([i]) => dated([0, i!]));
    expect(orderViolations(aroundTheIds, three, three, show).join('\n')).toContain('yet not');
  });

  it('when it answers 1 both ways', () => {
    const always = (): number => 1;
    expect(everyRow(always, dated, TWO, SIX_OF_TWO_KEYS).join('\n')).toContain('reversed 1');
  });

  it('when a row does not compare 0 with itself', () => {
    const grid = product(TWO).map(dated);
    const never = (): number => -1;
    expect(diagonalViolations(never, grid, show)).toHaveLength(grid.length);
  });
});

describe('the bounds the catalogue states for these grids', () => {
  it('byBytes compares two different lone surrogates equal, so the grid holds well-formed text', () => {
    expect(byBytes('\ud800', '\udc00')).toBe(0);
  });

  it('a store writes a lone surrogate as U+FFFD, so no row read from a store holds one', () => {
    const root = makeRoot('lone-surrogate');
    writeEntry(root, createMemory('a\ud800b'));
    expect(loadAllEntries(root, 'default').map((entry) => entry.content)).toEqual([
      'a' + String.fromCharCode(0xfffd) + 'b',
    ]);
  });
});
