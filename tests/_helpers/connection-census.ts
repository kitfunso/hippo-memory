import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { filesUnder, isSourceFile, lineOf, parseTs, ROOT, visit } from '../../scripts/invariants/lib.mjs';
import { scopeNames } from '../../scripts/invariants/sort.mjs';

export type ConnectionRole = 'writes a store' | 'read-only' | 'memory scratch' | 'lock probe' | 'checkpoint';

export const CONNECTION_ROLES: ReadonlyMap<string, ConnectionRole> = new Map<string, ConnectionRole>([
  ['src/db/connect.ts:connectWithFacts#1', 'writes a store'],
  ['src/db/grant.ts:withUnmigrated#1', 'writes a store'],
  ['src/db/connect.ts:walReadOnlyStore#1', 'read-only'],
  ['src/db/open.ts:openHippoDbReadOnly#1', 'read-only'],
  ['src/db/connect.ts:emptyReadOnlyStore#1', 'memory scratch'],
  ['src/db/continuity-tables.ts:objectsFromChain#1', 'memory scratch'],
  ['src/host/file-lock.ts:createViaSqlite#1', 'lock probe'],
  ['src/host/file-lock.ts:onePass#1', 'lock probe'],
  ['src/db/wal-checkpointer.ts:WORKER_SOURCE#1', 'checkpoint'],
]);

export interface ConnectionSite {
  readonly key: string;
  readonly file: string;
  readonly where: string;
  readonly memory: boolean;
  readonly readOnly: boolean;
}

const SITE_CLASS = 'DatabaseSync';
const STATEMENT_CALLS = new Set(['exec', 'prepare']);

function bare(node: ts.Expression): ts.Expression {
  let inner = node;
  while (ts.isParenthesizedExpression(inner) || ts.isAsExpression(inner) || ts.isNonNullExpression(inner)) {
    inner = inner.expression;
  }
  return inner;
}

function namesSiteClass(node: ts.Expression, aliases: ReadonlySet<string>): boolean {
  const inner = bare(node);
  if (ts.isIdentifier(inner)) return aliases.has(inner.text);
  if (ts.isPropertyAccessExpression(inner)) return inner.name.text === SITE_CLASS;
  return ts.isElementAccessExpression(inner) && ts.isStringLiteralLike(inner.argumentExpression)
    ? inner.argumentExpression.text === SITE_CLASS
    : false;
}

function aliasesIn(sf: ts.SourceFile, known: ReadonlySet<string>): Set<string> {
  const aliases = new Set(known);
  visit(sf, (node: ts.Node) => {
    if (!ts.isImportSpecifier(node) && !ts.isExportSpecifier(node) && !ts.isBindingElement(node)) return;
    const renamed = node.propertyName;
    if (renamed && ts.isIdentifier(renamed) && aliases.has(renamed.text) && ts.isIdentifier(node.name)) {
      aliases.add(node.name.text);
    }
  });
  visit(sf, (node: ts.Node) => {
    if (!ts.isVariableDeclaration(node) || !ts.isIdentifier(node.name) || node.initializer === undefined) return;
    if (namesSiteClass(node.initializer, aliases)) aliases.add(node.name.text);
  });
  return aliases;
}

function embeddedText(node: ts.Node): string | undefined {
  if (ts.isStringLiteralLike(node)) return node.text;
  if (!ts.isTemplateExpression(node)) return undefined;
  return node.head.text + node.templateSpans.map((span) => `<value>${span.literal.text}`).join('');
}

function holderOf(node: ts.Node): string {
  const holder = node.parent;
  return ts.isVariableDeclaration(holder) && ts.isIdentifier(holder.name) ? holder.name.text : 'embedded';
}

function keyOf(property: ts.ObjectLiteralElementLike): string | undefined {
  if (ts.isSpreadAssignment(property)) return undefined;
  const computed = ts.isComputedPropertyName(property.name);
  const name = computed ? property.name.expression : property.name;
  const literal = ts.isStringLiteralLike(name) || ts.isNumericLiteral(name) || (!computed && ts.isIdentifier(name));
  return literal ? name.text : undefined;
}

function readOnlyAfter(readOnly: boolean, property: ts.ObjectLiteralElementLike): boolean {
  const key = keyOf(property);
  if (key === undefined) return false;
  if (key !== 'readOnly') return readOnly;
  return ts.isPropertyAssignment(property) && property.initializer.kind === ts.SyntaxKind.TrueKeyword;
}

function readOnlyOption(call: ts.NewExpression): boolean {
  const options = call.arguments?.[1];
  if (options === undefined || !ts.isObjectLiteralExpression(options)) return false;
  return options.properties.reduce(readOnlyAfter, false);
}

interface Found {
  readonly scope: readonly string[];
  readonly line: number;
  readonly call: ts.NewExpression;
}

function sitesOf(sf: ts.SourceFile, outer: readonly string[], line: number, known: ReadonlySet<string>): Found[] {
  const aliases = aliasesIn(sf, known);
  const found: Found[] = [];
  visit(sf, (node: ts.Node) => {
    if (ts.isNewExpression(node) && namesSiteClass(node.expression, aliases)) {
      found.push({ scope: [...outer, ...scopeNames(node)], line: line + lineOf(sf, node) - 1, call: node });
    }
    const embedded = embeddedText(node);
    if (embedded?.includes(SITE_CLASS)) {
      const inner = ts.createSourceFile('embedded.js', embedded, ts.ScriptTarget.Latest, true);
      const scope = [...outer, ...scopeNames(node), holderOf(node)];
      found.push(...sitesOf(inner, scope, line + lineOf(sf, node) - 1, known));
    }
  });
  return found;
}

export function connectionSitesIn(
  sf: ts.SourceFile,
  file: string,
  known: ReadonlySet<string> = new Set([SITE_CLASS]),
): ConnectionSite[] {
  const perScope = new Map<string, number>();
  return sitesOf(sf, [], 1, known).map(({ scope, line, call }) => {
    const name = scope.length === 0 ? '<module>' : scope.join('>');
    const n = (perScope.get(name) ?? 0) + 1;
    perScope.set(name, n);
    const path = call.arguments?.[0];
    return {
      key: `${file}:${name}#${n}`,
      file,
      where: `${file}:${line}`,
      memory: path !== undefined && ts.isStringLiteralLike(path) && path.text === ':memory:',
      readOnly: readOnlyOption(call),
    };
  });
}

// SAFETY: parseTs returns the TypeScript syntax tree of the file it names.
const treeOf = (file: string): ts.SourceFile => parseTs(file) as ts.SourceFile;

const mentions = (text: string, names: ReadonlySet<string>): boolean =>
  [...names].some((name) => new RegExp(`\\b${name}\\b`).test(text));

export function connectionSites(): ConnectionSite[] {
  const files = [...sourceFiles()];
  const named = files.filter(([, text]) => mentions(text, new Set([SITE_CLASS])));
  const aliases = new Set(named.flatMap(([file]) => [...aliasesIn(treeOf(file), new Set([SITE_CLASS]))]));
  return files
    .filter(([, text]) => mentions(text, aliases))
    .flatMap(([file]) => connectionSitesIn(treeOf(file), file, aliases));
}

function statementText(argument: ts.Expression | undefined): string {
  if (argument === undefined) return '<no statement>';
  return embeddedText(argument) ?? `<not a literal: ${argument.getText()}>`;
}

export function statementsInSource(sf: ts.SourceFile): string[] {
  const found: string[] = [];
  visit(sf, (node: ts.Node) => {
    const call = ts.isCallExpression(node) ? node : undefined;
    const callee = call ? bare(call.expression) : undefined;
    if (call && callee && ts.isPropertyAccessExpression(callee) && STATEMENT_CALLS.has(callee.name.text)) {
      found.push(statementText(call.arguments[0]));
    }
    const embedded = embeddedText(node);
    if (embedded?.includes(SITE_CLASS)) {
      found.push(...statementsInSource(ts.createSourceFile('embedded.js', embedded, ts.ScriptTarget.Latest, true)));
    }
  });
  return found;
}

const PRAGMA_OR_BEGIN = /^(PRAGMA|BEGIN)\b/i;

export function roleProblem(site: ConnectionSite, role: ConnectionRole | undefined): string | undefined {
  if (role === undefined) return 'no role: add the site to CONNECTION_ROLES';
  if (role === 'memory scratch' && !site.memory) return "a memory scratch site opens a path other than ':memory:'";
  if (role === 'read-only' && !site.readOnly) return 'a read-only site does not pass { readOnly: true }';
  if (role !== 'lock probe' && role !== 'checkpoint') return undefined;
  const other = statementsInSource(treeOf(site.file)).filter((sql) => !PRAGMA_OR_BEGIN.test(sql));
  return other.length === 0 ? undefined : `runs more than pragmas and BEGIN: ${other.join('; ')}`;
}

const SWITCH =
  /ignore_check_constraints|writable_schema|defer_foreign_keys|legacy_alter_table|enableForeignKeyConstraints|foreign_keys\s*(?:=|\()\s*['"]?(?:off|0|false|no)\b/i;

let sources: ReadonlyMap<string, string> | undefined;

function sourceFiles(): ReadonlyMap<string, string> {
  if (sources === undefined) {
    // SAFETY: filesUnder returns repo-relative paths of the files it keeps.
    const files = filesUnder('src', isSourceFile) as string[];
    sources = new Map(files.map((file) => [file, readFileSync(join(ROOT, file), 'utf8')]));
  }
  return sources;
}

export function switchesIn(file: string, text: string): string[] {
  const lines = text.split('\n');
  return [...text.matchAll(new RegExp(SWITCH.source, 'gi'))].map((match) => {
    const line = text.slice(0, match.index).split('\n').length;
    return `${file}:${line}: ${lines[line - 1]!.trim()}`;
  });
}

export function constraintSwitches(): string[] {
  return [...sourceFiles()].flatMap(([file, text]) => switchesIn(file, text));
}
