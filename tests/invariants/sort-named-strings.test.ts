import { join } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { ROOT, visit } from '../../scripts/invariants/lib.mjs';
import { sortsIn } from '../../scripts/invariants/sort.mjs';

const DASHBOARD_LISTS = 'src/store/sqlite/reports/dashboard-lists.ts';
const KEYS = [
  'scanSql#1',
  'scanSql#2',
  'scanSql#3',
  'scanSql#4',
  'scanSql#5',
  'listScan#1',
  'listKey#1',
  'listKey#2',
].map((name) => `sort:${DASHBOARD_LISTS}:${name}`);

let typed: { checker: ts.TypeChecker; sf: ts.SourceFile } | undefined;

function program(): { checker: ts.TypeChecker; sf: ts.SourceFile } {
  if (typed) return typed;
  const file = join(ROOT, DASHBOARD_LISTS);
  const made = ts.createProgram({
    rootNames: [file],
    options: {
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      target: ts.ScriptTarget.ES2022,
      strict: true,
      noEmit: true,
      skipLibCheck: true,
      types: [],
    },
  });
  typed = { checker: made.getTypeChecker(), sf: made.getSourceFile(file)! };
  return typed;
}

function typesOfSortNamesOn(line: number): string[] {
  const { checker, sf } = program();
  const found: string[] = [];
  visit(sf, (node: ts.Node) => {
    if (!ts.isIdentifier(node) || node.text !== 'sort') return;
    if (sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1 !== line) return;
    const type = checker.getTypeAtLocation(node);
    const parts = type.isUnion() ? type.types : [type];
    const text = parts.every((part) => (part.flags & ts.TypeFlags.StringLiteral) !== 0) ? 'string literals' : '';
    found.push(text || checker.typeToString(type));
  });
  return found;
}

const SITES = new Map(sortsIn(DASHBOARD_LISTS).map((site) => [site.key, site]));

describe('every sort-named expression the sort lister cannot resolve in src/store and src/entry holds a string', () => {
  for (const key of KEYS) {
    // The first case type-checks the whole file, which can take over 5 s on a slow runner.
    it(key, { timeout: 60_000 }, () => {
      const site = SITES.get(key);
      expect(site?.unsupported).toBeTypeOf('string');
      const line = Number(site!.where.split(':').at(-1));
      const types = typesOfSortNamesOn(line);
      expect(types.length).toBeGreaterThan(0);
      expect(types).toEqual(types.map(() => 'string literals'));
    });
  }
});
