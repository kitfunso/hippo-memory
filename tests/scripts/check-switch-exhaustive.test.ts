import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ts from 'typescript';
import { findSwitchHits, missedMembers } from '../../scripts/checks/check-switch-exhaustive.mjs';

describe('check-switch-exhaustive', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'switch-exhaustive-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function compile(lines: string[]) {
    const src = join(dir, 'src');
    mkdirSync(src, { recursive: true });
    const file = join(src, 'entry.ts');
    writeFileSync(file, lines.join('\n'), 'utf8');
    const options = { target: ts.ScriptTarget.ES2022, strict: true, noEmit: true, noLib: true };
    return { program: ts.createProgram([file], options), src, file };
  }

  function hitsFor(...lines: string[]): string[] {
    const { program, src } = compile(lines);
    return findSwitchHits(program, src).hits.map((h) => `${h.file}:${h.line} ${h.text}`);
  }

  it('flags a switch that misses a member of a closed union, with the member and the line', () => {
    expect(
      hitsFor(
        "type Kind = 'a' | 'b' | 'c';",
        'export function label(kind: Kind): string {',
        '  switch (kind) {',
        "    case 'a':",
        "      return 'A';",
        "    case 'b':",
        "      return 'B';",
        '  }',
        "  return 'C';",
        '}',
      ),
    ).toEqual(["src/entry.ts:3 kind has no case for 'c'"]);
  });

  it('flags every missed member of a switch whose inferred return type tsc accepts', () => {
    expect(
      hitsFor(
        "type Kind = 'a' | 'b' | 'c';",
        'export function label(kind: Kind) {',
        '  switch (kind) {',
        "    case 'a':",
        "      return 'A';",
        '  }',
        '}',
      ),
    ).toEqual(["src/entry.ts:3 kind has no case for 'b'", "src/entry.ts:3 kind has no case for 'c'"]);
  });

  it('flags a default on a closed union that does not call assertNever, also when the return type proves the switch', () => {
    expect(
      hitsFor(
        "type Kind = 'a' | 'b';",
        'export function label(kind: Kind): string {',
        '  switch (kind) {',
        "    case 'a':",
        "      return 'A';",
        "    case 'b':",
        "      return 'B';",
        '    default:',
        "      return 'other';",
        '  }',
        '}',
      ),
    ).toEqual(['src/entry.ts:8 kind has a default that does not call assertNever']);
  });

  it('passes a switch that names every member, with no default or with a default that calls assertNever', () => {
    expect(
      hitsFor(
        "type Kind = 'a' | 'b';",
        'declare function assertNever(value: never): never;',
        'export function plain(kind: Kind): string {',
        '  switch (kind) {',
        "    case 'a':",
        "      return 'A';",
        "    case 'b':",
        "      return 'B';",
        '  }',
        '}',
        'export function guarded(kind: Kind): string {',
        '  switch (kind) {',
        "    case 'a':",
        "    case 'b':",
        "      return 'AB';",
        '    default:',
        '      return assertNever(kind);',
        '  }',
        '}',
      ),
    ).toEqual([]);
  });

  it('reads a case that names a const, and the members of a union its discriminant narrowed to', () => {
    expect(
      hitsFor(
        "const FIRST = 'a';",
        "type Kind = 'a' | 'b' | 'c';",
        'export function label(kind: Kind): string {',
        "  if (kind === 'c') return 'C';",
        '  switch (kind) {',
        '    case FIRST:',
        "      return 'A';",
        "    case 'b':",
        "      return 'B';",
        '  }',
        '}',
      ),
    ).toEqual([]);
  });

  it('flags a missed enum member, a missed number and a missed undefined', () => {
    expect(
      hitsFor(
        'enum Color { Red, Green, Blue }',
        'export function color(c: Color): string {',
        '  switch (c) {',
        '    case Color.Red:',
        "      return 'r';",
        '    case Color.Green:',
        "      return 'g';",
        '  }',
        "  return 'b';",
        '}',
        'export function digit(d: 1 | 2 | 3): string {',
        '  switch (d) {',
        '    case 1:',
        "      return 'one';",
        '    case 3:',
        "      return 'three';",
        '  }',
        "  return 'two';",
        '}',
        "export function maybe(m: 'x' | undefined): string {",
        '  switch (m) {',
        "    case 'x':",
        "      return 'x';",
        '  }',
        "  return 'none';",
        '}',
      ),
    ).toEqual([
      "src/entry.ts:3 c has no case for 'Color.Blue'",
      "src/entry.ts:12 d has no case for '2'",
      "src/entry.ts:21 m has no case for 'undefined'",
    ]);
  });

  it('leaves a switch on an open type alone, with or without a default', () => {
    expect(
      hitsFor(
        'export function open(text: string): string {',
        '  switch (text) {',
        "    case 'a':",
        "      return 'A';",
        '    default:',
        "      return 'other';",
        '  }',
        '}',
        'export function count(n: number): string {',
        '  switch (n) {',
        '    case 1:',
        "      return 'one';",
        '  }',
        "  return 'many';",
        '}',
      ),
    ).toEqual([]);
  });

  it('names the missed members of one switch node', () => {
    const { program, file } = compile([
      "type Kind = 'a' | 'b' | 'c';",
      'export function label(kind: Kind): number {',
      '  switch (kind) {',
      "    case 'b':",
      '      return 1;',
      '  }',
      '  return 0;',
      '}',
    ]);
    const sf = program.getSourceFile(file);
    const checker = program.getTypeChecker();
    const found: string[][] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isSwitchStatement(node)) found.push(missedMembers(node, checker));
      ts.forEachChild(node, visit);
    };
    if (sf) visit(sf);
    expect(found).toEqual([['a', 'c']]);
  });
});
