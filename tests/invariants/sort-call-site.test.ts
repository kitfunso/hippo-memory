import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { sortsInSource } from '../../scripts/invariants/sort.mjs';
import { sourceExpression } from '../_helpers/source-function.js';

interface Stamped {
  created: string;
  id: string;
}

function localsOf(source: string): string[][] {
  const sf = ts.createSourceFile('fixture.ts', source, ts.ScriptTarget.Latest, true);
  return sortsInSource(sf, 'fixture.ts').map((site: { local: string[] }) => site.local);
}

describe('the sort lister names what the sort call uses from an enclosing function', () => {
  it('finds none when the comparator is declared at module level', () => {
    expect(localsOf('const byId = (a, b) => a - b;\nexport function f(rows) { return rows.sort(byId); }')).toEqual([
      [],
    ]);
  });

  it('names a comparator the enclosing function declares', () => {
    const source = 'const byId = (a, b) => a - b;\nfunction f(rows) { const byId = () => 0; return rows.sort(byId); }';
    expect(localsOf(source)).toEqual([['byId']]);
  });

  it('names a comparator that is a parameter, a destructured parameter or a loop variable', () => {
    expect(localsOf('function f(rows, byId) { return rows.sort(byId); }')).toEqual([['byId']]);
    expect(localsOf('function f(rows, { byId }) { return rows.sort(byId); }')).toEqual([['byId']]);
    expect(localsOf('function f(rows, all) { for (const byId of all) rows.sort(byId); }')).toEqual([['byId']]);
  });

  it('names a comparator declared in a function that encloses the one holding the call', () => {
    const source = 'function f(rows) { const byId = () => 0; const g = () => rows.sort(byId); return g; }';
    expect(localsOf(source)).toEqual([['byId']]);
  });

  it('names a local that an arrow comparator calls', () => {
    const source =
      'const rank = (x) => x;\nfunction f(rows) { const rank = () => 0; return rows.sort((a, b) => rank(a) - rank(b)); }';
    expect(localsOf(source)).toEqual([['rank']]);
  });

  it('does not count the arrow comparator parameters or a property that shares a local name', () => {
    const source =
      'const cmp = (x, y) => x - y;\nfunction f(rows, a, at) { return rows.sort((a, b) => cmp(a.at, b.at)); }';
    expect(localsOf(source)).toEqual([[]]);
  });
});

describe('the comparator helper refuses a call site it cannot rebuild', () => {
  it('rejects an argument the sort call takes from an enclosing function', async () => {
    const site = { file: 'src/store/rules/order.ts', argument: 'oldestFirst', local: ['oldestFirst'] };
    await expect(sourceExpression(site)).rejects.toThrow('declared in an enclosing function');
  });

  it('rejects the case a local comparator shadows a module-level one', async () => {
    const source = 'const byId = (a, b) => a - b;\nfunction f(rows) { const byId = () => 0; return rows.sort(byId); }';
    const sf = ts.createSourceFile('fixture.ts', source, ts.ScriptTarget.Latest, true);
    const sites = sortsInSource(sf, 'fixture.ts').map((site: { argument: string; local: string[] }) => site);
    expect(sites).toHaveLength(1);
    await expect(sourceExpression({ file: 'src/store/rules/order.ts', ...sites[0]! })).rejects.toThrow('byId');
  });

  it('builds the comparator when the call site uses only module-level names', async () => {
    const compare = await sourceExpression<(a: Stamped, b: Stamped) => number>({
      file: 'src/store/rules/order.ts',
      argument: 'oldestFirst',
      local: [],
    });
    const early = { created: '2026-01-01T00:00:00.000Z', id: 'm1' };
    const late = { created: '2026-01-02T00:00:00.000Z', id: 'm1' };
    expect([compare(early, late), compare(late, early), compare(early, { ...early })]).toEqual([-1, 1, 0]);
  });
});
