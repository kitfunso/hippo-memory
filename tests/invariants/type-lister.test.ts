import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { typesInSource } from '../../scripts/invariants/type.mjs';

function keysOf(source: string): string[] {
  const sf = ts.createSourceFile('fixture.ts', source, ts.ScriptTarget.Latest, true);
  return typesInSource(sf, 'fixture.ts').map((row: { key: string }) => row.key);
}

describe('the type lister lists every assert function and every nominal type', () => {
  it('lists a brand intersection and a declared unique symbol', () => {
    const source = 'type Id = string & { readonly __brand: "id" };\ndeclare const TAG: unique symbol;';
    expect(keysOf(source)).toEqual(['type:brand:fixture.ts:Id', 'type:brand:fixture.ts:TAG']);
  });

  it('lists a const set to Symbol() or Symbol.for(), whose type is a unique symbol, and marks a let unsupported', () => {
    const source = "const OPEN = Symbol('open');\nlet loose = Symbol('loose');\nconst SHARED = Symbol.for('shared');";
    expect(keysOf(source)).toEqual([
      'type:brand:fixture.ts:OPEN',
      'type:unsupported:fixture.ts:Symbol',
      'type:brand:fixture.ts:SHARED',
    ]);
  });

  it('does not list a const that a local or an imported Symbol makes, since only the built-in gives a unique symbol', () => {
    const local = "const Symbol = { for: (key: string): number => key.length };\nconst LOCAL = Symbol.for('local');";
    const imported = "import { Symbol } from './made.js';\nconst IMPORTED = Symbol('imported');";
    expect([...keysOf(local), ...keysOf(imported)]).toEqual([]);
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

  it('does not list a class whose only #private member is static, since its instances stay structural', () => {
    expect(keysOf('class Registry { static #all = 1; name = 1; }')).toEqual([]);
  });

  it('lists a class with a #private member, which no other shape is assignable to, and not a plain class', () => {
    const source = 'class Grant { readonly #scope = 1; }\nclass Holder { #take() {} }\nclass Plain { scope = 1; }';
    expect(keysOf(source)).toEqual(['type:brand:fixture.ts:Grant', 'type:brand:fixture.ts:Holder']);
  });

  it('lists an assert function by its name', () => {
    const source = 'function assertId(value: unknown): asserts value is string {}\nconst assertOk = () => {};';
    expect(keysOf(source)).toEqual(['type:assert:fixture.ts:assertId', 'type:assert:fixture.ts:assertOk']);
  });

  it('lists an assert function held in an object property or declared ambient, and not a bare overload', () => {
    const source = [
      'const checks = { assertRow: (row: unknown): void => {} };',
      'declare function assertHost(value: unknown): asserts value is string;',
      'function assertPair(a: string): void;',
      'function assertPair(a: unknown): void {}',
    ].join('\n');
    expect(keysOf(source)).toEqual([
      'type:assert:fixture.ts:assertRow',
      'type:assert:fixture.ts:assertHost',
      'type:assert:fixture.ts:assertPair',
    ]);
  });

  it('lists an assert function whose property name is quoted or a literal computed key', () => {
    const source = [
      "const quoted = { 'assertRow': (row: unknown): void => {} };",
      "const method = { 'assertCell'(cell: unknown): void {} };",
      "const computed = { ['assertKey']: function (key: unknown): void {} };",
      'const named = { [name]: (value: unknown): void => {} };',
    ].join('\n');
    expect(keysOf(source)).toEqual([
      'type:assert:fixture.ts:assertRow',
      'type:assert:fixture.ts:assertCell',
      'type:assert:fixture.ts:assertKey',
    ]);
  });
});
