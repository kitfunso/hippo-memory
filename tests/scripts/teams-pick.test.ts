import { describe, expect, it } from 'vitest';
import { chipPick, firstMatch, nextPick } from '../../website/src/scripts/teams-pick.js';

interface Cell {
  id: string;
}

const rows: [string, string, string][] = [
  ['a1', 'Priya Nair', 'web-checkout'],
  ['b2', 'Tom Okafor', 'payments-api'],
  ['c3', 'Priya Nair', 'payments-api'],
  ['d4', 'Priya Nair', 'web-checkout'],
  ['e5', 'Lena Fischer', 'web-checkout'],
  ['f6', 'ci: payments-api', 'infra'],
];
const cells: Cell[] = rows.map(([id]) => ({ id }));
const at: Record<string, Cell> = Object.fromEntries(cells.map((c) => [c.id, c]));
const info = new Map(
  cells.map((c, i): [Cell, { author: string; text: string }] => {
    const [, author, project] = rows[i];
    return [c, { author, text: `${author}, ${project}`.toLowerCase() }];
  }),
);
const picked = ['b2', 'd4', 'f6'].map((id) => at[id]);

describe('/teams console selection rule', () => {
  it.each([
    ['an empty filter keeps the first picked cell', '', 'b2'],
    ['a filter that excludes the pick gives the first matching picked cell', 'web-checkout', 'd4'],
    ['no picked cell matching gives the first matching cell in the wall', 'lena', 'e5'],
    ['a filter that matches nothing gives null', 'zzz', null],
  ])('firstMatch: %s', (_name, q, want) => {
    expect(firstMatch(picked, cells, info, q)?.id ?? null).toBe(want);
  });

  it.each([
    ['an empty filter walks the picked cells first', '', 'b2', 'd4'],
    ['an empty filter goes on from the last picked cell to the rest of the wall', '', 'f6', 'a1'],
    ['an empty filter walks the unpicked cells in wall order', '', 'a1', 'c3'],
    ['an empty filter wraps from the last cell in the wall', '', 'e5', 'b2'],
    ['a filter walks the matching picked cells first', 'payments-api', 'b2', 'f6'],
    ['a filter goes on to the matching unpicked cells in wall order', 'payments-api', 'f6', 'c3'],
    ['a filter wraps from the last matching cell', 'web-checkout', 'e5', 'd4'],
    ['a filter starts at the first match from a pick it hides', 'web-checkout', 'b2', 'd4'],
    ['a filter that matches nothing gives null', 'zzz', 'b2', null],
  ])('nextPick: %s', (_name, q, from, want) => {
    expect(nextPick(picked, cells, info, q, at[from])?.id ?? null).toBe(want);
  });

  it.each([
    ['a person with a picked cell gets it first, before an earlier cell in the wall', 'Priya Nair', '', 'd4', ''],
    [
      'a filter that keeps the person gives their first match and stays',
      'Priya Nair',
      'payments-api',
      'c3',
      'payments-api',
    ],
    ['a filter prefers the picked match of that person', 'Priya Nair', 'web-checkout', 'd4', 'web-checkout'],
    ['a filter that excludes every cell clears itself and gives their first cell', 'Lena Fischer', 'infra', 'e5', ''],
    ['a workload row works like a person', 'ci: payments-api', 'web-checkout', 'f6', ''],
    ['a person with no cells gives null and keeps the filter', 'Aiko Tanaka', 'infra', null, 'infra'],
  ])('chipPick: %s', (_name, person, q, wantId, wantQ) => {
    const r = chipPick(person, picked, cells, info, q);
    expect([r.pick?.id ?? null, r.q]).toEqual([wantId, wantQ]);
  });
});
