import { describe, expect, it } from 'vitest';
import { firstMatch, nextPick } from '../../website/src/scripts/teams-pick.js';

interface Cell {
  id: string;
}

const rows: [string, string][] = [
  ['a1', 'priya nair, web-checkout'],
  ['b2', 'tom okafor, payments-api'],
  ['c3', 'priya nair, payments-api'],
  ['d4', 'tom okafor, web-checkout'],
  ['e5', 'lena fischer, web-checkout'],
  ['f6', 'ci: payments-api, infra'],
];
const cells: Cell[] = rows.map(([id]) => ({ id }));
const at: Record<string, Cell> = Object.fromEntries(cells.map((c) => [c.id, c]));
const info = new Map(cells.map((c, i): [Cell, { text: string }] => [c, { text: rows[i][1] }]));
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
    ['an empty filter walks the picked cells', '', 'b2', 'd4'],
    ['an empty filter wraps from the last picked cell', '', 'f6', 'b2'],
    ['an empty filter starts at the first picked cell from an unpicked pick', '', 'a1', 'b2'],
    ['a filter walks only matching cells in wall order', 'web-checkout', 'a1', 'd4'],
    ['a filter wraps from the last matching cell', 'web-checkout', 'e5', 'a1'],
    ['a filter starts at the first matching cell from a pick it hides', 'web-checkout', 'b2', 'a1'],
    ['a filter that matches nothing gives null', 'zzz', 'b2', null],
  ])('nextPick: %s', (_name, q, from, want) => {
    expect(nextPick(picked, cells, info, q, at[from])?.id ?? null).toBe(want);
  });
});
