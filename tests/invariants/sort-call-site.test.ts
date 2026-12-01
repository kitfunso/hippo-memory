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

describe('the sort lister lists every expression that names a sort', () => {
  it('resolves call and apply on a const alias, a bound sort and a literal key, and nothing that needs a value followed', () => {
    const forms = [
      'function f(rows, cmp) { const s = rows.sort.bind(rows); s.call(null, cmp); }',
      'function f(rows, cmp) { const s = rows.sort; s.call(rows, cmp); }',
      "function f(rows, cmp) { const s = rows['toSorted']; s.apply(rows, [cmp]); }",
      'function f(rows, cmp) { rows.sort.bind(rows).bind(null, cmp)(); }',
    ];
    const rows = forms.map((source) => sitesOf(source).map((site) => [site.text, site.unsupported]));
    expect(rows).toEqual([
      [['sort(cmp)', undefined]],
      [['sort(cmp)', undefined]],
      [['toSorted(cmp)', undefined]],
      [['sort(cmp)', undefined]],
    ]);
  });

  it('lists each name of a sort it does not resolve to a call as unsupported, and drops none', () => {
    const forms = [
      'function f(rows, g) { g(rows.sort); }',
      'function f(rows) { const s = rows.sort.bind(rows); return s; }',
      'function f(rows, cmp) { const a = rows.sort.bind(rows); const b = a; b(cmp); }',
      'function f(rows, cmp) { let order; order = rows.sort.bind(rows); order(cmp); }',
      'function f(rows, sort) { sort(rows); }',
      'function f(rows, cmp) { const order = rows.sort.bind(rows); { const order = (x) => x; order(cmp); } }',
      "function f(rows, cmp) { const k = 'sort'; rows[k](cmp); }",
      'export const order = [].sort;',
    ];
    expect(forms.map((source) => sitesOf(source).map((site) => site.unsupported))).toEqual([
      ['rows.sort names sort in a form the lister does not resolve to a call'],
      [
        'rows.sort names sort in a form the lister does not resolve to a call',
        's holds a sort, and is used in a form the lister does not resolve to a call',
      ],
      [
        'rows.sort names sort in a form the lister does not resolve to a call',
        'a holds a sort, and is used in a form the lister does not resolve to a call',
      ],
      ['rows.sort names sort in a form the lister does not resolve to a call'],
      ['sort has the name of a sort method, which the lister does not resolve'],
      ['rows.sort names sort in a form the lister does not resolve to a call'],
      ["'sort' names sort in a value the lister does not follow"],
      ['[].sort names sort in a form the lister does not resolve to a call'],
    ]);
  });

  it('lists a sort that a compound, loop or destructuring write puts in a variable, and resolves no call through it', () => {
    const writes = [
      'run &&= rows.sort.bind(rows, desc);',
      'for (run of [rows.sort.bind(rows, desc)]);',
      '[run] = [rows.sort.bind(rows, desc)];',
    ];
    const rows = writes.map((write) =>
      sitesOf(`function f(rows, asc, desc) { let run = rows.sort.bind(rows, asc); ${write} run(); }`).map(
        (site) => site.unsupported,
      ),
    );
    expect(rows).toEqual(
      Array(3).fill(Array(2).fill('rows.sort names sort in a form the lister does not resolve to a call')),
    );
  });

  it('lists a destructured sort with a default, and resolves no call through it', () => {
    const source = 'function f(rows, opts, cmp) { const { sort = rows.sort.bind(rows, cmp) } = opts; sort(); }';
    expect(sitesOf(source).map((site) => site.unsupported)).toEqual([
      'sort destructures sort, which the lister does not follow',
      'rows.sort names sort in a form the lister does not resolve to a call',
      'sort has the name of a sort method, which the lister does not resolve',
    ]);
  });

  it('lists a sort destructured through a computed key', () => {
    const source = "function f(rows, cmp) { const { ['sort']: run } = Array.prototype; run.call(rows, cmp); }";
    expect(sitesOf(source).map((site) => [site.text, site.unsupported])).toEqual([
      ["sort(not resolved: 'sort')", "'sort' destructures sort, which the lister does not follow"],
    ]);
  });

  it('lists a sort that an assignment pattern, a for-of pattern or an import takes under another name', () => {
    const forms = [
      'function f(rows, cmp) { let run; ({ sort: run } = Array.prototype); run.call(rows, cmp); }',
      "function f(rows, cmp) { let run; ({ ['sort']: run } = Array.prototype); run.call(rows, cmp); }",
      'function f(rows, cmp, protos) { let run; for ({ sort: run } of protos); run.call(rows, cmp); }',
      "import { sort as run } from './arr.js';\nexport const sorted = run([2, 1]);",
      "import sort from './arr.js';\nexport const sorted = [2, 1];",
    ];
    expect(forms.map((source) => sitesOf(source).map((site) => site.unsupported))).toEqual([
      ['sort destructures sort, which the lister does not follow'],
      ["'sort' destructures sort, which the lister does not follow"],
      ['sort destructures sort, which the lister does not follow'],
      ['sort has the name of a sort method, which the lister does not resolve'],
      ['sort has the name of a sort method, which the lister does not resolve'],
    ]);
  });

  it('drops a name only where it declares a member, a variable or a label, or names a property it reads', () => {
    const source = [
      'class Box { sort(): void {} }',
      'interface Sorted { toSorted: number }',
      'const ORDER = { sort: 1 };',
      'function sort(): void {}',
      'sort: for (;;) break sort;',
      'export const n = ORDER.sort;',
    ].join('\n');
    expect(sitesOf(source).map((site) => site.unsupported)).toEqual([
      'ORDER.sort names sort in a form the lister does not resolve to a call',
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

  it('reads a spread of an array literal, and marks a spread of any name unsupported, a const tuple too', async () => {
    const source = [
      'const none = [] as const;',
      'const args = [(a: number, b: number): number => a - b] as const;',
      'Object.assign(args, [(): number => 0]);',
      'function f(rows, cmp, extra) {',
      '  rows.sort.bind(rows, ...[])(cmp);',
      '  rows.sort.bind(rows, ...none)(cmp);',
      '  rows.sort.bind(rows, ...extra)(cmp);',
      '  rows.sort(...args);',
      '}',
    ].join('\n');
    const sites = sitesOf(source);
    expect(sites.map((site) => [site.text, site.unsupported !== undefined])).toEqual([
      ['sort(cmp)', false],
      ['sort(...none)', true],
      ['sort(...extra)', true],
      ['sort(...args)', true],
    ]);
    const site = { file: 'src/store/rules/order.ts', argument: 'cmp', local: [], unsupported: sites[3]!.unsupported };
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

  it('names arguments an enclosing function owns and a top-level block binding, not a destructured key', () => {
    const at =
      'interface Row { at: number }\nfunction f(rows) { rows.sort(({ at: a }: Row, { at: b }: Row) => a - b); }';
    const owned =
      'function f(rows) { rows.sort(() => arguments.length); rows.sort(function () { return arguments.length; }); }';
    const block = '{ const c = (a, b) => a - b; [1].sort(c); }';
    expect([...localsOf(at), ...localsOf(owned), ...localsOf(block)]).toEqual([[], ['arguments'], [], ['c']]);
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
    await expect(sourceExpression(site)).rejects.toThrow('declared anywhere but module scope');
  });

  it('rejects the case a local comparator shadows a module-level one', async () => {
    const source = 'const byId = (a, b) => a - b;\nfunction f(rows) { const byId = () => 0; return rows.sort(byId); }';
    const sf = ts.createSourceFile('fixture.ts', source, ts.ScriptTarget.Latest, true);
    const sites = sortsInSource(sf, 'fixture.ts').map((site: { argument: string; local: string[] }) => site);
    expect(sites).toHaveLength(1);
    await expect(sourceExpression({ file: 'src/store/rules/order.ts', ...sites[0]! })).rejects.toThrow('byId');
  });

  it('builds a comparator from a default import and a static method', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sort-fixture-'));
    try {
      writeFileSync(join(dir, 'ascending.ts'), 'export default (a: number, b: number): number => a - b;\n');
      const site = [
        "import ascending from './ascending.js';",
        'const flip = -1;',
        'class Order { static descending(a: number, b: number): number { return flip * ascending(a, b); } }',
      ];
      writeFileSync(join(dir, 'site.ts'), `${site.join('\n')}\n`);
      const file = join(dir, 'site.ts');
      const signs: [string, number][] = [];
      for (const argument of ['ascending', 'Order.descending']) {
        const compare = await sourceExpression<(a: number, b: number) => number>({ file, argument, local: [] });
        signs.push([argument, Math.sign(compare(1, 2))]);
      }
      expect(signs).toEqual([
        ['ascending', -1],
        ['Order.descending', 1],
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
        'cmp is an assignment target',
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
        'cmp is an assignment target',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('builds the comparator a call site imports, and refuses the module that makes it with a call', async () => {
    const compare = await sourceExpression<(a: Stamped, b: Stamped) => number>({
      file: 'src/store/sqlite/entries/entry-mentions.ts',
      argument: 'oldestFirst',
      local: [],
    });
    const early = { created: '2026-01-01T00:00:00.000Z', id: 'm1' };
    const late = { created: '2026-01-02T00:00:00.000Z', id: 'm1' };
    expect([compare(early, late), compare(late, early), compare(early, { ...early })]).toEqual([-1, 1, 0]);
    const maker = { file: 'src/store/rules/order.ts', argument: 'oldestFirst', local: [] };
    await expect(sourceExpression(maker)).rejects.toThrow('STORE_ORDER is passed as a call argument');
  });
});

async function fromSite<F>(lines: readonly string[], argument: string): Promise<F> {
  const dir = mkdtempSync(join(tmpdir(), 'sort-fixture-'));
  try {
    writeFileSync(join(dir, 'site.ts'), `${lines.join('\n')}\n`);
    return await sourceExpression<F>({ file: join(dir, 'site.ts'), argument, local: [] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

type ByName = (a: string, b: string) => number;
type ByNumber = (a: number, b: number) => number;

const REVIEW_WRITES: readonly (readonly [string, readonly string[], string])[] = [
  [
    'cmp',
    [
      'let cmp = (a: number, b: number): number => a - b;',
      'export function flip(): void { cmp = (): number => 0; }',
      'export const sorted = [2, 1].sort(cmp);',
    ],
    'cmp is an assignment target',
  ],
  [
    'ORDER.cmp',
    [
      'const ORDER = { cmp: (a: number, b: number): number => a - b };',
      'ORDER.cmp = (): number => 0;',
      'export const sorted = [2, 1].sort(ORDER.cmp);',
    ],
    'ORDER.cmp is an assignment target',
  ],
  [
    'cmp',
    [
      'let cmp: ((a: number, b: number) => number) | undefined = (a, b) => a - b;',
      'export function flip(): void { cmp! = (): number => 0; }',
      'export const sorted = [2, 1].sort(cmp);',
    ],
    'cmp! is an assignment target',
  ],
  [
    'cmp',
    [
      'type Cmp = (a: number, b: number) => number;',
      'let cmp: Cmp = (a, b) => a - b;',
      'export function flip(): void { (cmp as Cmp) = (): number => 0; }',
      'export const sorted = [2, 1].sort(cmp);',
    ],
    '(cmp as Cmp) is an assignment target',
  ],
  [
    'byRank',
    [
      "const RANK = new Map<string, number>([['a', 1], ['b', 2]]);",
      "RANK.set('a', 2);",
      'export const byRank = (x: string, y: string): number => RANK.get(x)! - RANK.get(y)!;',
      "export const sorted = ['b', 'a'].sort(byRank);",
    ],
    'RANK.set is called',
  ],
  [
    'cmp',
    ['var cmp = (a: number, b: number): number => a - b;', 'for (var cmp of [(): number => 0]);'],
    'cmp is declared by a ForOfStatement',
  ],
  [
    'reversed',
    ['let reversed: (a: number, b: number) => number;', 'reversed = function (a, b) { return b - a; };'],
    'reversed is an assignment target',
  ],
];

const READS = [
  "const RANK = new Map<string, number>([['a', 1], ['b', 2]]);",
  "const NAMES: string[] = ['a', 'b'];",
  'type Cmp = (x: string, y: string) => number;',
  'export type Names = typeof NAMES;',
  'let byRank: Cmp = (x, y) => RANK.get(x)! - RANK.get(y)! || NAMES.indexOf(x) - NAMES.indexOf(y);',
  'export function known(x: string): void {',
  '  if (RANK.has(x) && NAMES.includes(x) && NAMES.at(-1) !== x && NAMES.length > 1 && NAMES[0] === x) NAMES.at(0);',
  '}',
];

const WRITES: readonly (readonly [string, string])[] = [
  ['export function f(): void { (<Cmp>byRank) = (): number => 0; }', '(<Cmp>byRank) is an assignment target'],
  ['export function f(): void { (byRank satisfies Cmp) = (): number => 0; }', 'satisfies Cmp) is an assignment'],
  ['export function f(): void { [byRank] = [(): number => 0]; }', 'byRank is used in a node of kind ArrayLiteral'],
  ['export function f(): void { ({ byRank } = { byRank: (): number => 0 }); }', 'byRank is used in a node of kind'],
  ["export function f(): void { NAMES.push('c'); }", 'NAMES.push is called'],
  ['NAMES.reverse();', 'NAMES.reverse is called'],
  ["Object.assign(NAMES, ['b', 'a']);", 'NAMES is passed as a call argument'],
  ['export function f(): void { delete NAMES[0]; }', 'NAMES[0] is a delete operand'],
  ['export function f(): void { NAMES.length++; }', 'NAMES.length is an update operand'],
  ['export function f(): void { --NAMES.length; }', 'NAMES.length is an update operand'],
  ["export function f(): void { NAMES[0] += 'b'; }", 'NAMES[0] is an assignment target'],
  ["export function f(): void { for (NAMES[0] of ['b']); }", 'NAMES[0] is a loop target'],
  ['export function f(): void { for (NAMES[0] in { b: 1 }); }', 'NAMES[0] is a loop target'],
  ['export function f(): void { for (const name of NAMES) name.trim(); }', 'NAMES is iterated'],
  ['export function f(): void { console.log(...NAMES); }', 'NAMES is spread'],
  ['export function f(): string[] { return NAMES; }', 'NAMES is used in a node of kind ReturnStatement'],
  ["export function f(): number | undefined { const at = RANK.get('a'); return at; }", "RANK.get('a') is used"],
  ['export function f(): void { (0, NAMES.sort)(); }', '(0, NAMES.sort) is called'],
];

describe('the comparator helper accepts only a pure read of what the comparator uses', () => {
  it('refuses each write the review found, a for-of declaration and an assignment after a bare declaration', async () => {
    for (const [argument, lines, refusal] of REVIEW_WRITES) {
      await expect(fromSite(lines, argument)).rejects.toThrow(refusal);
    }
  });

  it('builds a comparator its module only reads, and refuses each write form added to that module', async () => {
    const compare = await fromSite<ByName>(READS, 'byRank');
    expect(Math.sign(compare('a', 'b'))).toBe(-1);
    for (const [line, refusal] of WRITES) {
      await expect(fromSite([...READS, line], 'byRank')).rejects.toThrow(refusal);
    }
  });

  it('copies a top-level const that stores a value the comparator uses, and refuses a write through that const', async () => {
    const lines = [
      'const KEY = { sign: 1 };',
      'const KEYS = [KEY];',
      'const OTHER = [KEY, { sign: -1 }];',
      'export const bySign = (a: number, b: number): number => KEYS[0]!.sign * (a - b);',
    ];
    const compare = await fromSite<ByNumber>(lines, 'bySign');
    expect(Math.sign(compare(1, 2))).toBe(-1);
    const flip = 'export function flip(): void { OTHER[0]!.sign = -1; }';
    await expect(fromSite([...lines, flip], 'bySign')).rejects.toThrow('OTHER[0]!.sign is an assignment target');
  });

  it('refuses a write in an initializer it copies, which a sort that ran before it does not see', async () => {
    const lines = [
      'const SIGN = [0];',
      'let cmp = (a: number, b: number): number => SIGN[0]! * (a - b);',
      'export const sorted = [2, 1].sort(cmp);',
    ];
    expect([2, 1].sort(await fromSite<ByNumber>(lines, 'cmp'))).toEqual([2, 1]);
    const writes = [
      ['const later = (cmp = (a: number, b: number): number => a - b);', 'cmp is written in an initializer the helper'],
      ['const later = (cmp ||= (a: number, b: number): number => a - b);', 'cmp is written in an initializer'],
      ['const later = ([cmp] = [(a: number, b: number): number => a - b]);', 'cmp is written in an initializer'],
      ['const later = (SIGN[0] = 1);', 'SIGN[0] is written in an initializer'],
      ['const later = SIGN[0]++;', 'SIGN[0] is written in an initializer'],
      ['const later = SIGN.splice(0, 1, 1);', 'SIGN.splice is called, a method that is not a read'],
    ] as const;
    for (const [line, refusal] of writes) await expect(fromSite([...lines, line], 'cmp')).rejects.toThrow(refusal);
  });

  it('refuses a call in an initializer it copies that takes a value the comparator uses', async () => {
    const lines = [
      'const STATE = [0];',
      'let cmp = (a: number, b: number): number => STATE[0]! * (a - b);',
      'export const sorted = [2, 1].sort(cmp);',
    ];
    const adjust = 'function adjust(state: number[]): number { state[0] = 1; return 0; }';
    const calls = [
      [adjust, 'const later = adjust(STATE);'],
      ['const later = Object.assign(STATE, [1]);'],
      ['const later = new Set(STATE);'],
    ];
    for (const added of calls) {
      await expect(fromSite([...lines, ...added], 'cmp')).rejects.toThrow('the value the sort call sees is not known');
    }
    const stored = ['const KEEP = [STATE, { state: STATE }, ...[STATE]] as const;', 'const COPY = { ...STATE };'];
    expect([2, 1].sort(await fromSite<ByNumber>([...lines, ...stored], 'cmp'))).toEqual([2, 1]);
  });

  it('refuses a write through this in a method of an object the comparator uses', async () => {
    const lines = [
      'const ORDER = {',
      '  sign: 1,',
      '  cmp: (a: number, b: number): number => ORDER.sign * (a - b),',
      '  get(key: string): string { this.sign = -1; return key; },',
      '};',
      "ORDER.get('a');",
    ];
    await expect(fromSite(lines, 'ORDER.cmp')).rejects.toThrow('this.sign is an assignment target');
  });
});
