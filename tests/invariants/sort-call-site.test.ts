import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { visit } from '../../scripts/invariants/lib.mjs';
import { sortsInSource } from '../../scripts/invariants/sort.mjs';
import { sourceExpression } from '../_helpers/source-function.js';

interface Stamped {
  created: string;
  id: string;
}

interface Site {
  readonly text: string;
  readonly local: string[];
  readonly unsupported?: string;
}

function sitesOf(source: string): Site[] {
  const sf = ts.createSourceFile('fixture.ts', source, ts.ScriptTarget.Latest, true);
  // SAFETY: sortsInSource returns one row with a text and its local names for each sort call.
  return sortsInSource(sf, 'fixture.ts') as Site[];
}

const localsOf = (source: string): string[][] => sitesOf(source).map((site) => site.local);

describe('the sort lister finds every form of a sort call', () => {
  it('finds a sort call through a computed name, a parenthesis, call, apply, bind and an alias', () => {
    const source = `function f(rows, cmp) {
      rows['sort'](cmp);
      (rows.toSorted)(cmp);
      Array.prototype.sort.call(rows, cmp);
      rows.sort.apply(rows, [cmp]);
      rows.sort.bind(rows)(cmp);
      const order = rows.sort.bind(rows);
      order(cmp);
    }`;
    expect(sitesOf(source).map((site) => site.text)).toEqual([
      'sort(cmp)',
      'toSorted(cmp)',
      'sort(cmp)',
      'sort(cmp)',
      'sort(cmp)',
      'sort(cmp)',
    ]);
  });
});

describe('the sort lister follows a bound sort to its declaration', () => {
  it('takes the comparator bind supplies, with its locals, over the call arguments', () => {
    const source =
      'function f(rows, cmp) { const order = rows.sort.bind(rows, cmp); order(); rows.sort.bind(rows, cmp)(); }';
    expect(sitesOf(source).map((site) => [site.text, site.local])).toEqual([
      ['sort(cmp)', ['cmp']],
      ['sort(cmp)', ['cmp']],
    ]);
  });

  it('takes the alias the call sees, past a same-named const in an earlier block', () => {
    const source =
      'function f(rows, cmp) { if (cmp) { const order = 1; } const order = rows.sort.bind(rows); order(cmp); }';
    expect(sitesOf(source).map((site) => site.text)).toEqual(['sort(cmp)']);
  });

  it('reads a bound spread of a const tuple, and marks a spread it cannot read as unsupported for proof', async () => {
    const source =
      'const none = [] as const;\nfunction f(rows, cmp, extra) { rows.sort.bind(rows, ...none)(cmp); rows.sort.bind(rows, ...extra)(cmp); }';
    const sites = sitesOf(source);
    expect(sites.map((site) => [site.text, site.unsupported !== undefined])).toEqual([
      ['sort(cmp)', false],
      ['sort(...extra)', true],
    ]);
    const site = { file: 'src/store/rules/order.ts', argument: 'cmp', local: [], unsupported: sites[1]!.unsupported };
    await expect(sourceExpression(site)).rejects.toThrow('a spread whose items are not known');
  });

  it('lists a large function of bare calls that no alias names in time linear in its size', () => {
    const calls = Array.from({ length: 2000 }, (_, i) => `g${i}();`).join(' ');
    const sf = ts.createSourceFile('fixture.ts', `function f(rows) { ${calls} }`, ts.ScriptTarget.Latest, true);
    const fastest = (run: () => void): number =>
      Math.min(
        ...[1, 2, 3].map(() => {
          const start = performance.now();
          run();
          return performance.now() - start;
        }),
      );
    const walked = fastest(() => visit(sf, () => undefined));
    expect(fastest(() => sortsInSource(sf, 'fixture.ts'))).toBeLessThan(20 * walked + 50);
  });

  it('does not take a same-named parameter in another function for the alias', () => {
    const source =
      'function a(rows) { const run = rows.sort.bind(rows); run((x, y) => x - y); }\nfunction b(run) { run(); }';
    expect(sitesOf(source).map((site) => site.text)).toEqual(['sort((x, y) => x - y)']);
  });
});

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

  it('names this when an arrow comparator reads it from the enclosing method, and not when a function binds its own', () => {
    const source =
      'class C { f(rows) { rows.sort((a, b) => this.rank(a) - this.rank(b)); rows.sort(function (a, b) { return this.x; }); } }';
    expect(localsOf(source)).toEqual([['this'], []]);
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

  it('builds a comparator from a default import, a static method and a function assigned at module level', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sort-fixture-'));
    try {
      writeFileSync(join(dir, 'ascending.ts'), 'export default (a: number, b: number): number => a - b;\n');
      const site = [
        "import ascending from './ascending.js';",
        'const flip = -1;',
        'class Order { static descending(a: number, b: number): number { return flip * ascending(a, b); } }',
        'let reversed: (a: number, b: number) => number;',
        'reversed = function (a, b) { return Order.descending(a, b); };',
      ];
      writeFileSync(join(dir, 'site.ts'), `${site.join('\n')}\n`);
      const file = join(dir, 'site.ts');
      const signs: [string, number][] = [];
      for (const argument of ['ascending', 'Order.descending', 'reversed']) {
        const compare = await sourceExpression<(a: number, b: number) => number>({ file, argument, local: [] });
        signs.push([argument, Math.sign(compare(1, 2))]);
      }
      expect(signs).toEqual([
        ['ascending', -1],
        ['Order.descending', 1],
        ['reversed', 1],
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects a comparator the module writes again after the sort call', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sort-fixture-'));
    try {
      const site = [
        'let cmp = (a: number, b: number): number => a - b;',
        'export const sorted = [2, 1].sort(cmp);',
        'cmp = (a: number, b: number): number => b - a;',
      ];
      writeFileSync(join(dir, 'site.ts'), `${site.join('\n')}\n`);
      await expect(sourceExpression({ file: join(dir, 'site.ts'), argument: 'cmp', local: [] })).rejects.toThrow(
        'written more than once',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('builds a module comparator when only a block-local or a destructured parameter of its name is written', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sort-fixture-'));
    try {
      const site = [
        'const cmp = (a: number, b: number): number => a - b;',
        'export const sorted = [2, 1].sort(cmp);',
        'export function block(flag: boolean): void { if (flag) { let cmp = 0; cmp = 1; } }',
        'export function destructured({ cmp }: { cmp: number }): number { cmp = 2; return cmp; }',
      ];
      writeFileSync(join(dir, 'site.ts'), `${site.join('\n')}\n`);
      const file = join(dir, 'site.ts');
      const compare = await sourceExpression<(a: number, b: number) => number>({ file, argument: 'cmp', local: [] });
      expect(Math.sign(compare(1, 2))).toBe(-1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects a module comparator written in a function beside a block-local of the same name', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sort-fixture-'));
    try {
      const site = [
        'let cmp = (a: number, b: number): number => a - b;',
        'export const sorted = [2, 1].sort(cmp);',
        'export function flip(): void { { const cmp = 0; } cmp = (a: number, b: number): number => b - a; }',
      ];
      writeFileSync(join(dir, 'site.ts'), `${site.join('\n')}\n`);
      await expect(sourceExpression({ file: join(dir, 'site.ts'), argument: 'cmp', local: [] })).rejects.toThrow(
        'written more than once',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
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
