import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { filesUnder, isSourceFile, lineOf, parseTs, ROOT, visit } from '../../scripts/invariants/lib.mjs';
import type { DashboardPageQuery } from '../../src/base/ports/store/dashboard-reads.js';
import { MemoryLists } from '../../src/store/sqlite/reports/dashboard-lists.js';
import { isHippoDbStore } from '../../src/store/sqlite/runtime/hippo-db-stores.js';
import { sqliteStoreOn } from '../../src/store/sqlite/store.js';
import { handlesOf, sqliteStore } from '../_helpers/env-global-opens.js';
import { makeRoot } from '../_helpers/make-root.js';

const RUNTIME = 'src/store/sqlite/runtime';
const SRC = filesUnder('src', isSourceFile);
const REFLECTION = ['getOwnPropertySymbols', 'ownKeys', 'getOwnPropertyDescriptors'];

function exported(sf: ts.SourceFile, name: string): boolean {
  return sf.statements.some((statement) => {
    const named =
      (ts.isVariableStatement(statement) &&
        statement.declarationList.declarations.some((d) => ts.isIdentifier(d.name) && d.name.text === name)) ||
      (ts.isClassDeclaration(statement) && statement.name?.text === name);
    const modifiers = ts.canHaveModifiers(statement) ? ts.getModifiers(statement) : undefined;
    if (named && modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) return true;
    if (ts.isExportAssignment(statement)) {
      return ts.isIdentifier(statement.expression) && statement.expression.text === name;
    }
    const clause = ts.isExportDeclaration(statement) ? statement.exportClause : undefined;
    if (clause === undefined || !ts.isNamedExports(clause)) return false;
    return clause.elements.some((e) => (e.propertyName ?? e.name).text === name);
  });
}

function usesOf(file: string, name: string, kind: (node: ts.Identifier) => string): string[] {
  const sf = parseTs(file);
  const found: string[] = [];
  visit(sf, (node: ts.Node) => {
    if (!ts.isIdentifier(node) || node.text !== name) return;
    const holder = node.parent;
    const declared = (ts.isVariableDeclaration(holder) || ts.isClassDeclaration(holder)) && holder.name === node;
    if (!declared) found.push(`${kind(node)} ${file}:${lineOf(sf, node)}`);
  });
  return found;
}

const isCall = (node: ts.Node, object: string, method: string): node is ts.CallExpression =>
  ts.isCallExpression(node) &&
  ts.isPropertyAccessExpression(node.expression) &&
  ts.isIdentifier(node.expression.expression) &&
  node.expression.expression.text === object &&
  node.expression.name.text === method;

function enumerableFlag(call: ts.CallExpression): string {
  const descriptor = call.arguments[2];
  if (descriptor === undefined || !ts.isObjectLiteralExpression(descriptor)) return 'define with an unread descriptor';
  const flag = descriptor.properties.find((p) => p.name !== undefined && p.name.getText() === 'enumerable');
  if (flag === undefined) return 'define';
  const off = ts.isPropertyAssignment(flag) && flag.initializer.kind === ts.SyntaxKind.FalseKeyword;
  return off ? 'define' : 'define enumerable';
}

function symbolUse(node: ts.Identifier): string {
  const holder = node.parent;
  if (ts.isComputedPropertyName(holder) || ts.isTypeQueryNode(holder)) return 'key';
  if (ts.isElementAccessExpression(holder) && holder.argumentExpression === node) return 'key';
  if (ts.isBinaryExpression(holder) && holder.left === node && holder.operatorToken.kind === ts.SyntaxKind.InKeyword) {
    return 'key';
  }
  if (isCall(holder, 'Object', 'hasOwn') && holder.arguments[1] === node) return 'key';
  if (isCall(holder, 'Object', 'defineProperty') && holder.arguments[1] === node) return enumerableFlag(holder);
  return 'leak';
}

function classUse(node: ts.Identifier): string {
  const holder = node.parent;
  if (ts.isNewExpression(holder) && holder.expression === node) return 'new';
  if (ts.isImportSpecifier(holder)) return holder.propertyName === undefined ? 'import' : 'renamed import';
  if (!ts.isTypeReferenceNode(holder)) return 'leak';
  const at = holder.parent;
  return ts.isAsExpression(at) || ts.isTypeAssertionExpression(at) || ts.isSatisfiesExpression(at) ? 'cast' : 'type';
}

function reflectionIn(files: readonly string[]): string[] {
  return files.flatMap((file) => {
    const text = readFileSync(join(ROOT, file), 'utf8');
    if (!REFLECTION.some((name) => text.includes(name))) return [];
    const sf = parseTs(file);
    const found: string[] = [];
    visit(sf, (node: ts.Node) => {
      const named = ts.isIdentifier(node) || ts.isStringLiteralLike(node);
      if (named && REFLECTION.includes(node.text)) found.push(`${node.text} ${file}:${lineOf(sf, node)}`);
    });
    return found;
  });
}

let reflection: string[] | undefined;
const reflectionInSrc = (): string[] => (reflection ??= reflectionIn(SRC));

const kindOf = (use: string): string => use.slice(0, use.lastIndexOf(' '));
const kinds = (uses: readonly string[]): string[] => [...new Set(uses.map(kindOf))].sort();

function symbolCheck(file: string, name: string) {
  const uses = kinds(usesOf(file, name, symbolUse));
  return { exported: exported(parseTs(file), name), kinds: uses, reflection: reflectionInSrc() };
}

describe('every brand type in src/store and src/entry is one only its own file can make', () => {
  it(`type:brand:${RUNTIME}/hippo-db-stores.ts:HIPPO_DB_MARK`, () => {
    expect(symbolCheck(`${RUNTIME}/hippo-db-stores.ts`, 'HIPPO_DB_MARK')).toEqual({
      exported: false,
      kinds: ['define enumerable', 'key'],
      reflection: [],
    });
    const root = makeRoot('brand-hippo-db');
    const store = sqliteStore(root);
    const unmarked = sqliteStoreOn(handlesOf(root));
    const marks = [isHippoDbStore(store), isHippoDbStore({ ...store }), isHippoDbStore(unmarked)];
    expect(marks).toEqual([true, true, false]);
  });

  it.each([
    [`type:brand:${RUNTIME}/worker-store.ts:OFF_LOOP`, `${RUNTIME}/worker-store.ts`, 'OFF_LOOP'],
    [`type:brand:${RUNTIME}/worker-store.ts:REBIND`, `${RUNTIME}/worker-store.ts`, 'REBIND'],
    ['type:brand:src/store/sqlite/store.ts:REOPEN', 'src/store/sqlite/store.ts', 'REOPEN'],
  ])('%s', (_key, file, name) => {
    expect(symbolCheck(file, name)).toEqual({ exported: false, kinds: ['define', 'key'], reflection: [] });
  });

  it('type:brand:src/store/sqlite/reports/dashboard-lists.ts:MemoryLists', () => {
    const users = SRC.filter((file) => readFileSync(join(ROOT, file), 'utf8').includes('MemoryLists'));
    expect(kinds(users.flatMap((file) => usesOf(file, 'MemoryLists', classUse)))).toEqual(['import', 'new', 'type']);
    const publicMembers: Pick<MemoryLists, keyof MemoryLists> = { page: MemoryLists.prototype.page };
    // @ts-expect-error #private members make MemoryLists nominal
    const forged: MemoryLists = publicMembers;
    // SAFETY: page reads this.#db before it reads the query, so this empty query is never read.
    const query = {} as DashboardPageQuery;
    expect(() => forged.page('default', query, 0)).toThrow(TypeError);
  });

  it.each([
    [`type:brand:${RUNTIME}/executor.ts:WorkerPool`, `${RUNTIME}/executor.ts`, 'WorkerPool'],
    [`type:brand:${RUNTIME}/worker-jobs.ts:WorkerStores`, `${RUNTIME}/worker-jobs.ts`, 'WorkerStores'],
  ])('%s', (_key, file, name) => {
    const found = kinds(usesOf(file, name, classUse));
    expect(exported(parseTs(file), name)).toBe(false);
    expect(found.includes('new')).toBe(true);
    expect(found.filter((kind) => kind !== 'new' && kind !== 'type')).toEqual([]);
  });
});
