#!/usr/bin/env node
import { resolve } from 'node:path';
import ts from 'typescript';
import { isMainModule } from '../lib/is-main-module.mjs';
import { memoryIdFinder, memoryIdTypeIn } from '../lib/memory-id-brand.mjs';
import { programFromConfig } from './check-floating-promises.mjs';

const BRAND_FILE = 'base/memory/memory-id.ts';

/** The type nodes a node casts to: `as T`, `<T>x`, `x is T`, and the explicit type arguments of a call. */
function castTargets(node) {
  if (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) {
    return ts.isConstTypeReference(node.type) ? [] : [{ kind: 'cast', type: node.type }];
  }
  if (ts.isTypePredicateNode(node)) return node.type ? [{ kind: 'type predicate', type: node.type }] : [];
  if (ts.isCallExpression(node)) return (node.typeArguments ?? []).map((type) => ({ kind: 'type argument', type }));
  return [];
}

/**
 * Every cast, type predicate and explicit call type argument in the program's files under `srcDir`, outside
 * memory-id.ts, whose target type holds MemoryId at any depth.
 * @param {ts.Program} program
 * @param {string} srcDir
 * @returns {{ file: string, line: number, kind: string, target: string, path: string }[]}
 */
export function findBrandCasts(program, srcDir) {
  const root = resolve(srcDir).replace(/\\/g, '/');
  const brandFile = `${root}/${BRAND_FILE}`;
  const checker = program.getTypeChecker();
  const holds = memoryIdFinder(program, memoryIdTypeIn(program, brandFile), { producedOnly: true });
  const hits = [];
  for (const sf of program.getSourceFiles()) {
    if (sf.isDeclarationFile || !sf.fileName.startsWith(`${root}/`) || sf.fileName === brandFile) continue;
    const visit = (node) => {
      for (const { kind, type } of castTargets(node)) {
        const path = holds(checker.getTypeFromTypeNode(type));
        if (path !== undefined) {
          const { line } = sf.getLineAndCharacterOfPosition(type.getStart(sf));
          hits.push({ file: sf.fileName.slice(root.length + 1), line: line + 1, kind, target: type.getText(sf), path });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return hits.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
}

if (isMainModule(import.meta.url)) {
  const hits = findBrandCasts(programFromConfig('tsconfig.json'), 'src');
  if (hits.length > 0) {
    console.error('\nCasts, type predicates and type arguments in src/ that target a type holding MemoryId:');
    for (const h of hits) {
      console.error(`  src/${h.file}:${h.line}  ${h.kind} ${h.target}  (MemoryId at ${h.path || 'the type itself'})`);
    }
    console.error(
      "\nFix: make the id with parseMemoryId, or parseMemoryIdInput where the input is a caller's (src/base/memory/memory-id.ts).\n",
    );
    process.exit(1);
  }
  console.log('No cast, type predicate or type argument in src/ targets a type that holds MemoryId. OK.');
}
