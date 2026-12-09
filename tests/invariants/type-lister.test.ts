import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { typesInSource } from '../../scripts/invariants/type.mjs';

function keysOf(source: string): string[] {
  const sf = ts.createSourceFile('fixture.ts', source, ts.ScriptTarget.Latest, true);
  return typesInSource(sf, 'fixture.ts').map((row: { key: string }) => row.key);
}

describe('the type lister lists every assert function and every nominal type', () => {
  it('lists a const set to Symbol() or Symbol.for(), whose type is a unique symbol, and marks a let unsupported', () => {
    const source = "const OPEN = Symbol('open');\nlet loose = Symbol('loose');\nconst SHARED = Symbol.for('shared');";
    expect(keysOf(source)).toEqual([
      'type:brand:fixture.ts:OPEN',
      'type:unsupported:fixture.ts:Symbol',
      'type:brand:fixture.ts:SHARED',
    ]);
  });

  it('lists a Symbol call as a brand only when its type is a unique symbol, and marks every other form unsupported', () => {
    const forms = [
      'const CAST = Symbol() as symbol;',
      'const PAREN = (Symbol)();',
      'const GLOBAL = globalThis.Symbol();',
      'const TYPED: symbol = Symbol();',
    ];
    expect(forms.map(keysOf)).toEqual(Array(4).fill(['type:unsupported:fixture.ts:Symbol']));
    expect(keysOf("const WRAPPED = (Symbol('wrapped'));")).toEqual(['type:brand:fixture.ts:WRAPPED']);
  });

  it('marks a computed read of the global Symbol unsupported', () => {
    expect(keysOf("register(globalThis['Symbol']('tag'));")).toEqual(['type:unsupported:fixture.ts:Symbol']);
  });

  it('marks every use of the global object other than a named member read unsupported', () => {
    const forms = [
      'const { Symbol: S } = globalThis;',
      'let S; ({ Symbol: S } = globalThis);',
      "const { ['Symbol']: S } = globalThis;",
      "const { Symbol } = globalThis;\nconst TAG = Symbol('tag');",
      'const g = global;',
      'const S = globalThis[name];',
      "const S = Reflect.get(globalThis, 'Symbol');",
    ];
    expect(forms.map(keysOf)).toEqual(Array(forms.length).fill(['type:unsupported:fixture.ts:Symbol']));
    expect(keysOf('const url = globalThis.URL;\nconst f = global.fetch;')).toEqual([]);
  });

  it('drops only a read of a well-known symbol, and marks every other Symbol property unsupported', () => {
    const source = 'const make = Symbol.prototype.constructor;\nconst it = Symbol.iterator;';
    expect(keysOf(source)).toEqual(['type:unsupported:fixture.ts:Symbol']);
  });

  it('lists each use of the built-in Symbol it does not read as unsupported, and not a well-known symbol or a type', () => {
    const unread = [
      'const S = Symbol;',
      "class C { static readonly K = Symbol('k'); }",
      "register(Symbol('passed'));",
      "const KEY = Symbol.keyFor(Symbol.for('k'));",
      "let loose = Symbol('loose');",
    ];
    const read = ['const it = Symbol.iterator;', 'type Maker = typeof Symbol;'];
    expect(keysOf([...unread, ...read].join('\n'))).toEqual(Array(6).fill('type:unsupported:fixture.ts:Symbol'));
  });
});
