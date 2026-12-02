import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { bindingOf, filesUnder, isSourceFile, lineOf, parseTs, ROOT, visit } from '../../scripts/invariants/lib.mjs';
import { scopeNames } from '../../scripts/invariants/sort.mjs';
import { tokensOf } from '../../scripts/invariants/sql-text.mjs';
import { DatabaseSync } from '../../src/db/sqlite.js';

export type ConnectionRole = 'writes a store' | 'read-only' | 'memory scratch' | 'lock probe' | 'checkpoint';

export const CONNECTION_ROLES: ReadonlyMap<string, ConnectionRole> = new Map<string, ConnectionRole>([
  ['src/db/connect.ts:connectWithFacts#1', 'writes a store'],
  ['src/db/grant.ts:withUnmigrated#1', 'writes a store'],
  ['src/db/connect.ts:walReadOnlyStore#1', 'read-only'],
  ['src/db/open.ts:openHippoDbReadOnly#1', 'read-only'],
  ['src/db/connect.ts:sealedOpen#1', 'read-only'],
  ['src/db/reader-sides.ts:dropReaderSides#1', 'read-only'],
  ['src/db/reader-sides.ts:dropReaderSides#2', 'lock probe'],
  ['src/db/connect.ts:headerOf#1', 'read-only'],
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
  readonly unresolved?: string;
}

const SITE_CLASS = 'DatabaseSync';
const MODULE = 'node:sqlite';
const STATEMENT_CALLS = new Set(['exec', 'prepare']);
function connectionMethods(): ReadonlySet<string> {
  const probe = new DatabaseSync(':memory:');
  try {
    return new Set(Object.getOwnPropertyNames(Object.getPrototypeOf(probe)).filter((name) => name !== 'close'));
  } finally {
    probe.close();
  }
}

const CONNECTION_METHODS = connectionMethods();

const WRAPPERS = new Set([
  ts.SyntaxKind.ParenthesizedExpression,
  ts.SyntaxKind.AsExpression,
  ts.SyntaxKind.NonNullExpression,
  ts.SyntaxKind.SatisfiesExpression,
  ts.SyntaxKind.TypeAssertionExpression,
]);

function outermost(node: ts.Node): ts.Node {
  let outer = node;
  while (WRAPPERS.has(outer.parent.kind)) outer = outer.parent;
  return outer;
}

type Wrapper =
  | ts.ParenthesizedExpression
  | ts.AsExpression
  | ts.NonNullExpression
  | ts.SatisfiesExpression
  | ts.TypeAssertion;

const isWrapper = (node: ts.Node): node is Wrapper => WRAPPERS.has(node.kind);

function unwrapped(node: ts.Expression): ts.Expression {
  let inner = node;
  while (isWrapper(inner)) inner = inner.expression;
  return inner;
}

function memberKey(node: ts.Node): string | undefined {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (!ts.isElementAccessExpression(node)) return undefined;
  const key = unwrapped(node.argumentExpression);
  return ts.isStringLiteralLike(key) || ts.isNumericLiteral(key) ? key.text : undefined;
}

function literalName(name: ts.Node): string | undefined {
  const key = ts.isComputedPropertyName(name) ? unwrapped(name.expression) : name;
  if (ts.isStringLiteralLike(key) || ts.isNumericLiteral(key)) return key.text;
  return ts.isIdentifier(key) && key === name ? key.text : undefined;
}

const isClassBase = (node: ts.ExpressionWithTypeArguments): boolean =>
  ts.isHeritageClause(node.parent) &&
  node.parent.token === ts.SyntaxKind.ExtendsKeyword &&
  ts.isClassLike(node.parent.parent);

function inType(node: ts.Node): boolean {
  for (let up = node.parent; up !== undefined; up = up.parent) {
    if (ts.isExpressionWithTypeArguments(up)) return !isClassBase(up);
    if (ts.isTypeNode(up)) return true;
  }
  return false;
}

function declares(holder: ts.Node, node: ts.Node): boolean {
  if (ts.isBindingElement(holder) || ts.isImportSpecifier(holder) || ts.isExportSpecifier(holder)) {
    return holder.name === node || holder.propertyName === node;
  }
  const named =
    ts.isVariableDeclaration(holder) ||
    ts.isParameter(holder) ||
    ts.isFunctionDeclaration(holder) ||
    ts.isClassDeclaration(holder) ||
    ts.isImportClause(holder) ||
    ts.isNamespaceImport(holder) ||
    ts.isPropertyAssignment(holder) ||
    ts.isPropertyAccessExpression(holder) ||
    ts.isClassElement(holder) ||
    ts.isTypeElement(holder);
  return named && holder.name === node;
}

const isReference = (node: ts.Identifier): boolean => !inType(node) && !declares(node.parent, node);

type Outcome =
  | { readonly kind: 'site'; readonly call: ts.NewExpression }
  | { readonly kind: 'alias' | 'namespace'; readonly name: string; readonly binding?: ts.Identifier }
  | { readonly kind: 'unresolved'; readonly node: ts.Node; readonly why: string };

const bound = (kind: 'alias' | 'namespace', binding: ts.Identifier): Outcome => ({ kind, name: binding.text, binding });

const unresolved = (node: ts.Node, why: string): Outcome => ({
  kind: 'unresolved',
  node,
  why: `${node.getText()} ${why}`,
});

function elementOutcome(element: ts.BindingElement, from: string): Outcome[] {
  const key = element.dotDotDotToken === undefined ? literalName(element.propertyName ?? element.name) : undefined;
  if (key === undefined) return [unresolved(element, `takes a member of ${from} the census cannot name`)];
  if (key !== SITE_CLASS) return [];
  if (ts.isIdentifier(element.name)) return [bound('alias', element.name)];
  return [unresolved(element, `takes ${SITE_CLASS} into a pattern the census does not follow`)];
}

function valuePlace(value: ts.Node): Outcome[] {
  const outer = outermost(value);
  const holder = outer.parent;
  if (ts.isVariableDeclaration(holder) && holder.initializer === outer) {
    if (ts.isIdentifier(holder.name)) return [bound('namespace', holder.name)];
    if (ts.isObjectBindingPattern(holder.name)) return holder.name.elements.flatMap((e) => elementOutcome(e, MODULE));
  }
  const member =
    (ts.isPropertyAccessExpression(holder) || ts.isElementAccessExpression(holder)) && holder.expression === outer;
  if (member && memberKey(holder) !== undefined) return [];
  if (member) return [unresolved(holder, `reads a member of ${MODULE} the census cannot name`)];
  return [unresolved(outer, `holds ${MODULE} in a form the census does not resolve`)];
}

function importOutcomes({ importClause: clause }: ts.ImportDeclaration): Outcome[] {
  if (clause === undefined || clause.isTypeOnly) return [];
  const found: Outcome[] = clause.name ? [bound('namespace', clause.name)] : [];
  const bindings = clause.namedBindings;
  if (bindings !== undefined && ts.isNamespaceImport(bindings)) return [...found, bound('namespace', bindings.name)];
  const named = (bindings?.elements ?? []).filter(
    (spec) => !spec.isTypeOnly && (spec.propertyName ?? spec.name).text === SITE_CLASS,
  );
  return [...found, ...named.map((spec) => bound('alias', spec.name))];
}

function exportOutcomes(declaration: ts.ExportDeclaration): Outcome[] {
  const clause = declaration.exportClause;
  if (clause === undefined || declaration.isTypeOnly) return [];
  if (ts.isNamespaceExport(clause)) {
    return [unresolved(declaration, 'exports the module under a name the census does not follow')];
  }
  return clause.elements
    .filter((spec) => !spec.isTypeOnly && (spec.propertyName ?? spec.name).text === SITE_CLASS)
    .map((spec): Outcome => ({ kind: 'alias', name: spec.name.text }));
}

function modulePlace(literal: ts.StringLiteralLike): Outcome[] {
  const outer = outermost(literal);
  const holder = outer.parent;
  if (ts.isImportDeclaration(holder)) return importOutcomes(holder);
  if (ts.isExportDeclaration(holder)) return exportOutcomes(holder);
  if (ts.isCallExpression(holder) && holder.arguments[0] === outer) return valuePlace(holder);
  return [unresolved(holder, `names ${MODULE} in a form the census does not resolve`)];
}

function classPlace(expression: ts.Node): Outcome[] {
  const outer = outermost(expression);
  const holder = outer.parent;
  if (ts.isNewExpression(holder) && holder.expression === outer) return [{ kind: 'site', call: holder }];
  if (ts.isVariableDeclaration(holder) && holder.initializer === outer && ts.isIdentifier(holder.name)) {
    return [bound('alias', holder.name)];
  }
  return [unresolved(outer, `uses ${SITE_CLASS} in a form the census does not resolve`)];
}

interface Names {
  readonly spelled: Set<string>;
  readonly aliases: Set<ts.Symbol>;
  readonly namespaces: Set<ts.Symbol>;
}

const symbolOf = (node: ts.Identifier): ts.Symbol | undefined => bindingOf(node);

function boundKind(node: ts.Identifier, names: Names): 'alias' | 'namespace' | undefined {
  const symbol = symbolOf(node);
  if (symbol === undefined) return names.spelled.has(node.text) ? 'alias' : undefined;
  if (names.namespaces.has(symbol)) return 'namespace';
  return names.aliases.has(symbol) ? 'alias' : undefined;
}

function renamed(node: ts.Node, { spelled }: Names): Outcome[] {
  if (ts.isImportSpecifier(node)) {
    const from = node.propertyName ?? node.name;
    return !node.isTypeOnly && spelled.has(from.text) ? [bound('alias', node.name)] : [];
  }
  if (ts.isExportSpecifier(node)) {
    const from = node.propertyName;
    return from !== undefined && spelled.has(from.text) ? [{ kind: 'alias', name: node.name.text }] : [];
  }
  if (!ts.isBindingElement(node)) return [];
  const key = literalName(node.propertyName ?? node.name);
  if (key === undefined || !spelled.has(key)) return [];
  if (ts.isIdentifier(node.name)) return [bound('alias', node.name)];
  return [unresolved(node, `takes ${key} into a pattern the census does not follow`)];
}

function writtenName(node: ts.Node, { spelled }: Names): Outcome[] {
  const reference = ts.isIdentifier(node) && isReference(node) ? node.text : undefined;
  const name = ts.isPropertyAssignment(node) ? literalName(node.name) : reference;
  if (name === undefined || !spelled.has(name) || !isAssignedPattern(node)) return [];
  return [unresolved(node, `writes ${name} in a form the census does not follow`)];
}

function outcomesAt(node: ts.Node, names: Names): Outcome[] {
  if (ts.isStringLiteralLike(node) && node.text === MODULE) return modulePlace(node);
  const written = writtenName(node, names);
  if (written.length > 0) return written;
  const kind = ts.isIdentifier(node) && isReference(node) ? boundKind(node, names) : undefined;
  if (kind === 'namespace') return valuePlace(node);
  if (kind === 'alias') return classPlace(node);
  const member = (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) && !inType(node);
  if (member && memberKey(node) === SITE_CLASS) return classPlace(node);
  return renamed(node, names);
}

function isKey(node: ts.Node): boolean {
  const outer = outermost(node);
  const up = outer.parent;
  const keyed = ts.isElementAccessExpression(up) && up.argumentExpression === outer;
  return keyed || ts.isComputedPropertyName(up) || declares(up, node) || inType(node);
}

function embeddedSource(node: ts.Node): string | undefined {
  const text = embeddedText(node);
  const source = text !== undefined && text !== MODULE && (text.includes(SITE_CLASS) || text.includes(MODULE));
  return source && !isKey(node) ? text : undefined;
}

function embeddedText(node: ts.Node): string | undefined {
  if (ts.isStringLiteralLike(node)) return node.text;
  if (!ts.isTemplateExpression(node)) return undefined;
  return node.head.text + node.templateSpans.map((span) => `<value>${span.literal.text}`).join('');
}

const parseEmbedded = (text: string): ts.SourceFile =>
  ts.createSourceFile('embedded.ts', text, ts.ScriptTarget.Latest, true);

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
  readonly outcome: Outcome;
}

function record(outcome: Outcome, names: Names): void {
  if (outcome.kind !== 'alias' && outcome.kind !== 'namespace') return;
  if (outcome.kind === 'alias') names.spelled.add(outcome.name);
  if (outcome.binding === undefined) return;
  const symbol = symbolOf(outcome.binding);
  if (symbol === undefined) throw new Error(`${outcome.binding.getText()}: the census found no binding for this name`);
  (outcome.kind === 'alias' ? names.aliases : names.namespaces).add(symbol);
}

function namesIn(sf: ts.SourceFile, known: ReadonlySet<string>): Names {
  const names: Names = { spelled: new Set(known), aliases: new Set(), namespaces: new Set() };
  const size = (): number => names.spelled.size + names.aliases.size + names.namespaces.size;
  for (let before = -1; before !== size();) {
    before = size();
    visit(sf, (node: ts.Node) => {
      for (const outcome of outcomesAt(node, names)) record(outcome, names);
    });
  }
  return names;
}

function sitesOf(sf: ts.SourceFile, outer: readonly string[], line: number, known: ReadonlySet<string>): Found[] {
  const names = namesIn(sf, known);
  const found: Found[] = [];
  visit(sf, (node: ts.Node) => {
    const at = { scope: [...outer, ...scopeNames(node)], line: line + lineOf(sf, node) - 1 };
    for (const outcome of outcomesAt(node, names)) {
      if (outcome.kind === 'site' || outcome.kind === 'unresolved') found.push({ ...at, outcome });
    }
    const embedded = embeddedSource(node);
    if (embedded !== undefined) {
      found.push(...sitesOf(parseEmbedded(embedded), [...at.scope, holderOf(node)], at.line, known));
    }
  });
  return found;
}

function siteOf({ outcome }: Found): Pick<ConnectionSite, 'memory' | 'readOnly' | 'unresolved'> {
  if (outcome.kind !== 'site') {
    const why = outcome.kind === 'unresolved' ? outcome.why : outcome.kind;
    return { memory: false, readOnly: false, unresolved: why };
  }
  const path = outcome.call.arguments?.[0];
  const memory = path !== undefined && ts.isStringLiteralLike(path) && path.text === ':memory:';
  return { memory, readOnly: readOnlyOption(outcome.call) };
}

export function connectionSitesIn(
  sf: ts.SourceFile,
  file: string,
  known: ReadonlySet<string> = new Set([SITE_CLASS]),
): ConnectionSite[] {
  const perScope = new Map<string, number>();
  return sitesOf(sf, [], 1, known).map((found) => {
    const name = found.scope.length === 0 ? '<module>' : found.scope.join('>');
    const n = (perScope.get(name) ?? 0) + 1;
    perScope.set(name, n);
    return { key: `${file}:${name}#${n}`, file, where: `${file}:${found.line}`, ...siteOf(found) };
  });
}

// SAFETY: parseTs returns the TypeScript syntax tree of the file it names.
const treeOf = (file: string): ts.SourceFile => parseTs(file) as ts.SourceFile;

const mentions = (text: string, names: ReadonlySet<string>): boolean =>
  text.includes(MODULE) || [...names].some((name) => new RegExp(`\\b${name}\\b`).test(text));

export function connectionSites(): ConnectionSite[] {
  const files = [...sourceFiles()];
  const named = files.filter(([, text]) => mentions(text, new Set([SITE_CLASS])));
  const aliases = new Set(named.flatMap(([file]) => [...namesIn(treeOf(file), new Set([SITE_CLASS])).spelled]));
  return files
    .filter(([, text]) => mentions(text, aliases))
    .flatMap(([file]) => connectionSitesIn(treeOf(file), file, aliases));
}

function statementsOf(text: string): string[] {
  const cuts: number[] = tokensOf(text)
    .filter((token: { text: string }) => token.text === ';')
    .map((token: { start: number }) => token.start);
  const starts = [0, ...cuts.map((cut) => cut + 1)];
  return [...cuts, text.length].map((end, i) => text.slice(starts[i], end).trim()).filter((sql) => sql.length > 0);
}

function statementTexts(argument: ts.Expression | undefined): string[] {
  if (argument === undefined) return ['<no statement>'];
  const text = embeddedText(argument);
  return text === undefined ? [`<not a literal: ${argument.getText()}>`] : statementsOf(text);
}

const PATTERN_PARTS = new Set([
  ...WRAPPERS,
  ts.SyntaxKind.ObjectLiteralExpression,
  ts.SyntaxKind.ArrayLiteralExpression,
  ts.SyntaxKind.PropertyAssignment,
  ts.SyntaxKind.ShorthandPropertyAssignment,
  ts.SyntaxKind.SpreadElement,
  ts.SyntaxKind.SpreadAssignment,
]);

const isAssignment = (kind: ts.SyntaxKind): boolean =>
  kind >= ts.SyntaxKind.FirstAssignment && kind <= ts.SyntaxKind.LastAssignment;

function isAssignedPattern(start: ts.Node): boolean {
  let target = start;
  while (PATTERN_PARTS.has(target.parent.kind)) target = target.parent;
  const up = target.parent;
  if (ts.isBinaryExpression(up)) return up.left === target && isAssignment(up.operatorToken.kind);
  return (ts.isForOfStatement(up) || ts.isForInStatement(up)) && up.initializer === target;
}

function isPatternKey(node: ts.Node): boolean {
  const holder = node.parent;
  if (ts.isBindingElement(holder)) {
    return holder.propertyName === node || (holder.propertyName === undefined && holder.name === node);
  }
  const property = ts.isPropertyAssignment(holder) || ts.isShorthandPropertyAssignment(holder);
  return property && holder.name === node && isAssignedPattern(holder);
}

function methodUse(node: ts.Node): readonly string[] {
  const access = ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node);
  const name = access ? memberKey(node) : undefined;
  if (access && name === undefined) return [`<a member the census cannot name: ${node.getText()}>`];
  if (!access) {
    const text = ts.isIdentifier(node) || ts.isStringLiteralLike(node) ? node.text : undefined;
    const keyed = ts.isStringLiteralLike(node) && ts.isElementAccessExpression(outermost(node).parent);
    const taken = text !== undefined && CONNECTION_METHODS.has(text) && !keyed;
    const named = ts.isIdentifier(node) ? isPatternKey(node) : true;
    return taken && named ? [`<takes ${text} in a form the census does not resolve: ${node.parent.getText()}>`] : [];
  }
  if (name === undefined || !CONNECTION_METHODS.has(name)) return [];
  if (!STATEMENT_CALLS.has(name)) return [`<calls ${name}, a connection method other than exec, prepare and close>`];
  const outer = outermost(node);
  const call = outer.parent;
  const called = ts.isCallExpression(call) && call.expression === outer;
  return called ? statementTexts(call.arguments[0]) : [`<${name} is used but not called: ${outer.getText()}>`];
}

export function statementsInSource(sf: ts.SourceFile): string[] {
  const found: string[] = [];
  visit(sf, (node: ts.Node) => {
    found.push(...methodUse(node));
    const embedded = embeddedSource(node);
    if (embedded !== undefined) found.push(...statementsInSource(parseEmbedded(embedded)));
  });
  return found;
}

const PRAGMA_OR_BEGIN = /^(PRAGMA|BEGIN)\b/i;

export function roleProblem(site: ConnectionSite, role: ConnectionRole | undefined): string | undefined {
  if (site.unresolved !== undefined) return site.unresolved;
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
