import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import ts from 'typescript';
import { findBrandCasts } from '../../scripts/checks/check-brand-casts.mjs';
import { findPublicBrands } from '../../scripts/checks/check-public-brands.mjs';

const OPTIONS: ts.CompilerOptions = {
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.NodeNext,
  moduleResolution: ts.ModuleResolutionKind.NodeNext,
  strict: true,
  noEmit: true,
  skipLibCheck: true,
  types: [],
};

const BRAND = [
  'declare const memoryIdBrand: unique symbol;',
  'export type MemoryId = string & { readonly [memoryIdBrand]: true };',
].join('\n');

const SRC_FILES = {
  'src/base/memory/memory-id.ts': `${BRAND}\nexport function parseMemoryId(raw: string): MemoryId {\n  return raw as MemoryId;\n}\n`,
  'src/row-cast.ts': [
    "import type { MemoryId } from './base/memory/memory-id.js';",
    'interface Row { id: MemoryId; n: number }',
    "export const row = JSON.parse('{}') as Row;",
    'export const rows = [] as Row[];',
  ].join('\n'),
  'src/type-argument.ts': [
    "import type { MemoryId } from './base/memory/memory-id.js';",
    'declare function pick<T>(raw: unknown): T;',
    "export const id = pick<MemoryId>('x');",
    "export const wrapped = pick<Promise<MemoryId | undefined>>('x');",
  ].join('\n'),
  'src/type-predicate.ts': [
    "import type { MemoryId } from './base/memory/memory-id.js';",
    "export const isId = (raw: unknown): raw is MemoryId => typeof raw === 'string';",
    "export const angle = <MemoryId>'y';",
  ].join('\n'),
  'src/clean.ts': [
    "import type { MemoryId } from './base/memory/memory-id.js';",
    'interface Plain { id: string }',
    'interface Takes { go(id: MemoryId): void }',
    'declare function pick<T>(raw: unknown): T;',
    'export const plain = {} as Plain;',
    'export const takes = {} as Takes;',
    'export const handler = {} as (id: MemoryId) => void;',
    'export const picked = pick<Takes>(1);',
    'export const frozen = [1, 2] as const;',
  ].join('\n'),
} satisfies Record<string, string>;

const DIST_FILES = {
  'dist/memory-id.d.ts': `${BRAND}\n`,
  'dist/internal.d.ts': [
    "import type { MemoryId } from './memory-id.js';",
    'export declare function internalOnly(id: MemoryId): void;',
    'export interface Hidden { id: MemoryId }',
  ].join('\n'),
  'dist/index.d.ts': [
    "import type { MemoryId } from './memory-id.js';",
    'export interface Store { forget(id: MemoryId): void }',
    'export interface Plain { id: string }',
    'export declare const label: string;',
  ].join('\n'),
  'dist/reexport.d.ts': "export { internalOnly } from './internal.js';\n",
  'dist/clean.d.ts': "export type { Plain } from './index.js';\nexport declare const label: string;\n",
} satisfies Record<string, string>;

describe('check-brands', { timeout: 30_000 }, () => {
  let dir: string;
  let hits: ReturnType<typeof findBrandCasts>;
  let publicProgram: ts.Program;

  const at = (name: string): string => join(dir, name).replace(/\\/g, '/');
  const write = (files: Record<string, string>): string[] =>
    Object.entries(files).map(([name, text]) => {
      mkdirSync(dirname(join(dir, name)), { recursive: true });
      writeFileSync(join(dir, name), text, 'utf8');
      return at(name);
    });
  const castsIn = (file: string): { line: number; kind: string; path: string }[] =>
    hits.filter((h) => h.file === file).map(({ line, kind, path }) => ({ line, kind, path }));
  const publicHits = (...entries: string[]): { name: string; path: string }[] =>
    findPublicBrands(publicProgram, entries.map(at), at('dist/memory-id.d.ts')).map(({ name, path }) => ({
      name,
      path,
    }));

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'brands-'));
    const srcProgram = ts.createProgram(write(SRC_FILES), OPTIONS);
    hits = findBrandCasts(srcProgram, join(dir, 'src'));
    publicProgram = ts.createProgram(write(DIST_FILES), OPTIONS);
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('fails a cast to a row type that holds an id: MemoryId field', () => {
    expect(castsIn('row-cast.ts')).toEqual([
      { line: 3, kind: 'cast', path: '.id' },
      { line: 4, kind: 'cast', path: '<0>.id' },
    ]);
  });

  it('fails a call whose explicit type argument holds MemoryId, also inside a Promise', () => {
    expect(castsIn('type-argument.ts')).toEqual([
      { line: 3, kind: 'type argument', path: '' },
      { line: 4, kind: 'type argument', path: '<0>' },
    ]);
  });

  it('fails a type predicate and an angle-bracket cast to MemoryId', () => {
    expect(castsIn('type-predicate.ts')).toEqual([
      { line: 2, kind: 'type predicate', path: '' },
      { line: 3, kind: 'cast', path: '' },
    ]);
  });

  it('passes a plain row, a type that only takes a MemoryId, as const, and the cast inside memory-id.ts', () => {
    expect(castsIn('clean.ts')).toEqual([]);
    expect(castsIn('base/memory/memory-id.ts')).toEqual([]);
  });

  it('fails an export of a published entry that holds MemoryId, also through a re-export', () => {
    expect(publicHits('dist/index.d.ts')).toEqual([{ name: 'Store', path: '.forget(id)' }]);
    expect(publicHits('dist/reexport.d.ts')).toEqual([{ name: 'internalOnly', path: '(id)' }]);
  });

  it('passes an internal type that holds MemoryId when no entry exports it', () => {
    expect(publicHits('dist/clean.d.ts')).toEqual([]);
  });

  it('refuses to run without a MemoryId to look for', () => {
    expect(() => findPublicBrands(publicProgram, [at('dist/index.d.ts')], at('dist/internal.d.ts'))).toThrow(
      /exports no MemoryId/,
    );
  });
});
