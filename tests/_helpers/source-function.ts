import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import ts from 'typescript';
import { bindingOf, moduleBindings } from '../../scripts/invariants/lib.mjs';

const ROOT = join(import.meta.dirname, '..', '..');

interface Import {
  readonly spec: string;
  readonly imported: string;
}

const SITE = '__site';

const WRAPPERS = new Set([
  ts.SyntaxKind.ParenthesizedExpression,
  ts.SyntaxKind.NonNullExpression,
  ts.SyntaxKind.AsExpression,
  ts.SyntaxKind.TypeAssertionExpression,
  ts.SyntaxKind.SatisfiesExpression,
]);
const READ_METHODS = new Set(['get', 'has', 'indexOf', 'includes', 'at']);
const SORTS = new Set(['sort', 'toSorted']);
const FLOWS = new Set([
  ts.SyntaxKind.QuestionQuestionToken,
  ts.SyntaxKind.BarBarToken,
  ts.SyntaxKind.AmpersandAmpersandToken,
]);
const READ_UNARY = new Set([
  ts.SyntaxKind.ExclamationToken,
  ts.SyntaxKind.MinusToken,
  ts.SyntaxKind.PlusToken,
  ts.SyntaxKind.TildeToken,
]);
const READ_PLACES = new Set([
  ts.SyntaxKind.TypeOfExpression,
  ts.SyntaxKind.VoidExpression,
  ts.SyntaxKind.TemplateSpan,
  ts.SyntaxKind.ExpressionStatement,
  ts.SyntaxKind.IfStatement,
  ts.SyntaxKind.WhileStatement,
  ts.SyntaxKind.DoStatement,
  ts.SyntaxKind.ForStatement,
  ts.SyntaxKind.SwitchStatement,
  ts.SyntaxKind.CaseClause,
]);
const VALUELESS = new Set([
  ts.SyntaxKind.InterfaceDeclaration,
  ts.SyntaxKind.TypeAliasDeclaration,
  ts.SyntaxKind.ImportClause,
  ts.SyntaxKind.ImportSpecifier,
  ts.SyntaxKind.NamespaceImport,
]);

const isAssignment = (kind: ts.SyntaxKind): boolean =>
  kind >= ts.SyntaxKind.FirstAssignment && kind <= ts.SyntaxKind.LastAssignment;

function outermost(node: ts.Node): ts.Node {
  let outer = node;
  while (WRAPPERS.has(outer.parent.kind)) outer = outer.parent;
  return outer;
}

type Wrapper =
  | ts.ParenthesizedExpression
  | ts.NonNullExpression
  | ts.AsExpression
  | ts.TypeAssertion
  | ts.SatisfiesExpression;

const isWrapper = (node: ts.Node): node is Wrapper => WRAPPERS.has(node.kind);

function innermost(node: ts.Expression): ts.Expression {
  let inner = node;
  while (isWrapper(inner)) inner = inner.expression;
  return inner;
}

function memberKey(node: ts.Node): string | undefined {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  const literal = ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression);
  return literal ? node.argumentExpression.text : undefined;
}

const isTypeOnly = (node: ts.Node): boolean => ts.isTypeNode(node) && !ts.isExpressionWithTypeArguments(node);

function inType(node: ts.Node): boolean {
  for (let up = node.parent; up !== undefined; up = up.parent) {
    if (ts.isExpressionWithTypeArguments(up)) {
      const clause = up.parent;
      return (
        ts.isHeritageClause(clause) &&
        (clause.token === ts.SyntaxKind.ImplementsKeyword || ts.isInterfaceDeclaration(clause.parent))
      );
    }
    if (isTypeOnly(up)) return true;
  }
  return false;
}

const isAccess = (node: ts.Node): node is ts.PropertyAccessExpression | ts.ElementAccessExpression =>
  ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node);

interface Read {
  readonly node: ts.Node;
  readonly bare: boolean;
  readonly why?: string;
}

function readOf(reference: ts.Node): Read {
  let node = outermost(reference);
  let bare = true;
  for (let up = node.parent; isAccess(up) && up.expression === node; up = node.parent) {
    const member = outermost(up);
    const call = member.parent;
    const called = ts.isCallExpression(call) && call.expression === member;
    if (called && !READ_METHODS.has(memberKey(up) ?? '')) {
      return { node: up, bare: false, why: `${up.getText()} is called, a method that is not a read` };
    }
    node = called ? outermost(call) : member;
    bare = false;
  }
  return { node, bare };
}

function callRefusal(call: ts.CallExpression, node: ts.Node, bare: boolean): string | undefined {
  if (call.expression === node) return bare ? undefined : 'is called';
  const sorts = call.arguments[0] === node && SORTS.has(memberKey(innermost(call.expression)) ?? '');
  return sorts ? undefined : 'is passed as a call argument';
}

function placeRefusal(up: ts.Node, node: ts.Node, bare: boolean, site: ts.Node): string | undefined {
  if (ts.isCallExpression(up)) return callRefusal(up, node, bare);
  if (ts.isPrefixUnaryExpression(up)) return READ_UNARY.has(up.operator) ? undefined : 'is an update operand';
  if (ts.isPostfixUnaryExpression(up)) return 'is an update operand';
  if (ts.isDeleteExpression(up)) return 'is a delete operand';
  if (up === site || READ_PLACES.has(up.kind)) return undefined;
  if (ts.isSpreadElement(up) || ts.isSpreadAssignment(up)) return 'is spread';
  if (ts.isForInStatement(up) || ts.isForOfStatement(up)) {
    return up.initializer === node ? 'is a loop target' : 'is iterated';
  }
  return `is used in a node of kind ${ts.SyntaxKind[up.kind]}`;
}

function readRefusal({ node: start, bare }: Read, site: ts.Node): string | undefined {
  let node = start;
  for (;;) {
    const up = node.parent;
    if (ts.isBinaryExpression(up)) {
      const operator = up.operatorToken.kind;
      const target = up.left === node ? 'is an assignment target' : 'is assigned to a name';
      if (isAssignment(operator)) return `${node.getText()} ${target}`;
      const flows = FLOWS.has(operator) || (operator === ts.SyntaxKind.CommaToken && up.right === node);
      if (!flows) return undefined;
    } else if (!ts.isConditionalExpression(up) || up.condition === node) {
      const why = placeRefusal(up, node, bare, site);
      return why === undefined ? undefined : `${node.getText()} ${why}`;
    }
    node = outermost(up);
  }
}

function referenceRefusal(reference: ts.Node, site: ts.Node): string | undefined {
  if (inType(reference)) return undefined;
  const read = readOf(reference);
  return read.why ?? readRefusal(read, site);
}

const PATTERN_PARTS = new Set([
  ...WRAPPERS,
  ts.SyntaxKind.ArrayLiteralExpression,
  ts.SyntaxKind.ObjectLiteralExpression,
  ts.SyntaxKind.SpreadElement,
  ts.SyntaxKind.SpreadAssignment,
  ts.SyntaxKind.PropertyAssignment,
  ts.SyntaxKind.ShorthandPropertyAssignment,
]);

function isWritten(node: ts.Node): boolean {
  let target = node;
  while (PATTERN_PARTS.has(target.parent.kind)) target = target.parent;
  const up = target.parent;
  if (ts.isBinaryExpression(up)) return up.left === target && isAssignment(up.operatorToken.kind);
  if (ts.isForInStatement(up) || ts.isForOfStatement(up)) return up.initializer === target;
  if (ts.isPrefixUnaryExpression(up)) return !READ_UNARY.has(up.operator);
  return ts.isPostfixUnaryExpression(up) || ts.isDeleteExpression(up);
}

const STORE_PARTS = new Set([
  ts.SyntaxKind.ArrayLiteralExpression,
  ts.SyntaxKind.ObjectLiteralExpression,
  ts.SyntaxKind.SpreadElement,
  ts.SyntaxKind.SpreadAssignment,
  ts.SyntaxKind.ShorthandPropertyAssignment,
]);

function storePart(up: ts.Node, node: ts.Node): boolean {
  if (STORE_PARTS.has(up.kind)) return true;
  if (ts.isPropertyAssignment(up)) return up.initializer === node;
  if (ts.isConditionalExpression(up)) return up.condition !== node;
  if (!ts.isBinaryExpression(up)) return false;
  const operator = up.operatorToken.kind;
  return FLOWS.has(operator) || (operator === ts.SyntaxKind.CommaToken && up.right === node);
}

function isStored(start: ts.Node): boolean {
  let node = start;
  while (storePart(node.parent, node)) node = outermost(node.parent);
  const up = node.parent;
  return ts.isVariableDeclaration(up) && up.initializer === node;
}

function loadingRefusal(reference: ts.Node, site: ts.Node): string | undefined {
  if (inType(reference)) return undefined;
  const read = readOf(reference);
  if (read.why !== undefined) return read.why;
  if (isWritten(read.node)) return `${read.node.getText()} is written in an initializer the helper copies`;
  return isStored(read.node) ? undefined : readRefusal(read, site);
}

function variableOf(declaration: ts.Node): ts.VariableDeclaration | undefined {
  let up = declaration;
  while (ts.isBindingElement(up) || ts.isObjectBindingPattern(up) || ts.isArrayBindingPattern(up)) up = up.parent;
  return ts.isVariableDeclaration(up) ? up : undefined;
}

interface Values {
  readonly count: number;
  readonly why?: string;
}

const NONE: Values = { count: 0 };
const ONE: Values = { count: 1 };

function valuesOf(declaration: ts.Declaration): Values {
  const variable = variableOf(declaration);
  if (variable !== undefined) {
    const list = variable.parent;
    const statement = ts.isVariableDeclarationList(list) && ts.isVariableStatement(list.parent);
    if (!statement) return { count: 0, why: `is declared by a ${ts.SyntaxKind[list.parent.kind]}` };
    return variable.initializer === undefined ? NONE : ONE;
  }
  if (ts.isFunctionDeclaration(declaration)) return declaration.body === undefined ? NONE : ONE;
  if (ts.isClassDeclaration(declaration) || ts.isEnumDeclaration(declaration)) return ONE;
  return VALUELESS.has(declaration.kind)
    ? NONE
    : { count: 0, why: `is declared by a ${ts.SyntaxKind[declaration.kind]}` };
}

interface Refusal {
  readonly at: ts.Node;
  readonly why: string;
}

function declarationRefusal(binding: ts.Symbol): Refusal | undefined {
  const declarations = binding.declarations ?? [];
  let values = 0;
  for (const declaration of declarations) {
    const found = valuesOf(declaration);
    if (found.why !== undefined) return { at: declaration, why: `${binding.name} ${found.why}` };
    values += found.count;
  }
  const why = `${binding.name} is declared with a value more than once`;
  return values > 1 ? { at: declarations[declarations.length - 1]!, why } : undefined;
}

const isDeclarationName = (binding: ts.Symbol, identifier: ts.Identifier): boolean =>
  (binding.declarations ?? []).some((declaration) => ts.getNameOfDeclaration(declaration) === identifier);

function referenceOf(node: ts.Node, bindings: ReadonlySet<ts.Symbol>): ts.Symbol | undefined {
  if (!ts.isIdentifier(node)) return undefined;
  const binding: ts.Symbol | undefined = bindingOf(node);
  return binding !== undefined && bindings.has(binding) && !isDeclarationName(binding, node) ? binding : undefined;
}

const deferred = (node: ts.Node): boolean => ts.isFunctionLike(node) || ts.isClassElement(node);

interface Place {
  readonly statement: ts.Node;
  readonly loading: boolean;
}

function statementAt(node: ts.Node): Place {
  let statement = node;
  let loading = true;
  while (!ts.isSourceFile(statement.parent)) {
    statement = statement.parent;
    if (deferred(statement)) loading = false;
  }
  return { statement, loading };
}

interface Closure {
  readonly bindings: ReadonlySet<ts.Symbol>;
  readonly statements: ReadonlySet<ts.Node>;
}

function useRefusal(node: ts.Node, { bindings, statements }: Closure, site: ts.Node): Refusal | undefined {
  const binding = referenceOf(node, bindings);
  const self = node.kind === ts.SyntaxKind.ThisKeyword;
  if (binding === undefined && !self) return undefined;
  const { statement, loading } = statementAt(node);
  const copied = statements.has(statement);
  if (self && (!copied || loading)) return undefined;
  const why = copied && loading ? loadingRefusal(node, site) : referenceRefusal(node, site);
  return why === undefined ? undefined : { at: node, why };
}

function refusalIn(sf: ts.SourceFile, closure: Closure, site: ts.Node): Refusal | undefined {
  for (const binding of closure.bindings) {
    const found = declarationRefusal(binding);
    if (found !== undefined) return found;
  }
  let first: Refusal | undefined;
  const walk = (node: ts.Node): void => {
    first ??= useRefusal(node, closure, site);
    if (first === undefined) ts.forEachChild(node, walk);
  };
  walk(sf);
  return first;
}

function insideFunction(node: ts.Node): boolean {
  for (let up = node.parent; up !== undefined; up = up.parent) if (ts.isFunctionLike(up)) return true;
  return false;
}

function statementOf(sf: ts.SourceFile, node: ts.Node): ts.Statement | undefined {
  if (insideFunction(node)) return undefined;
  return sf.statements.find((statement) => statement.pos <= node.pos && node.end <= statement.end);
}

function usedBindings(node: ts.Node, modules: ReadonlySet<ts.Symbol>): Set<ts.Symbol> {
  const used = new Set<ts.Symbol>();
  const walk = (n: ts.Node): void => {
    if (isTypeOnly(n)) return;
    const binding: ts.Symbol | undefined = ts.isIdentifier(n) ? bindingOf(n) : undefined;
    if (binding !== undefined && modules.has(binding)) used.add(binding);
    ts.forEachChild(n, walk);
  };
  walk(node);
  return used;
}

function storesBinding(statement: ts.Statement, bindings: ReadonlySet<ts.Symbol>, site: ts.Node): boolean {
  let found = false;
  const walk = (node: ts.Node): void => {
    if (deferred(node)) return;
    found ||= referenceOf(node, bindings) !== undefined && referenceRefusal(node, site) !== undefined;
    if (!found) ts.forEachChild(node, walk);
  };
  walk(statement);
  return found;
}

function closureOf(sf: ts.SourceFile, site: ts.VariableStatement): Closure {
  const modules: ReadonlySet<ts.Symbol> = moduleBindings(sf);
  const declaration = site.declarationList.declarations[0]!;
  const bindings = new Set<ts.Symbol>();
  const statements = new Set<ts.Statement>([site]);
  const queue: ts.Statement[] = [site];
  const copy = (statement: ts.Statement): void => {
    if (!statements.has(statement)) queue.push(statement);
    statements.add(statement);
  };
  while (queue.length > 0) {
    for (const binding of usedBindings(queue.pop()!, modules)) {
      if (bindings.has(binding)) continue;
      bindings.add(binding);
      for (const owner of binding.declarations ?? []) {
        const statement = statementOf(sf, owner);
        if (statement !== undefined && !ts.isImportDeclaration(statement)) copy(statement);
      }
    }
    if (queue.length > 0) continue;
    const stores = (s: ts.Statement): boolean => ts.isVariableStatement(s) && storesBinding(s, bindings, declaration);
    sf.statements.filter((statement) => !statements.has(statement) && stores(statement)).forEach(copy);
  }
  return { bindings, statements };
}

function importOf(binding: ts.Symbol): Import | undefined {
  const declaration = binding.declarations?.[0];
  if (declaration === undefined) return undefined;
  const specifier = ts.isImportSpecifier(declaration) ? declaration : undefined;
  const namespace = ts.isNamespaceImport(declaration);
  const clause = specifier?.parent.parent ?? (namespace ? declaration.parent : declaration);
  if (!ts.isImportClause(clause) || clause.isTypeOnly || specifier?.isTypeOnly) return undefined;
  const spec = clause.parent.moduleSpecifier;
  if (!ts.isStringLiteral(spec)) return undefined;
  const imported = specifier ? (specifier.propertyName ?? specifier.name).text : namespace ? '*' : 'default';
  return { spec: spec.text, imported };
}

async function importedValue(file: string, { spec, imported }: Import): Promise<object> {
  if (!spec.startsWith('.')) throw new Error(`${file} imports ${spec}, which a test cannot rebuild from source`);
  const target = resolve(dirname(resolve(ROOT, file)), spec.replace(/\.js$/, '.ts'));
  const loaded: object = await import(/* @vite-ignore */ target);
  return imported === '*' ? loaded : new Map(Object.entries(loaded)).get(imported);
}

export interface SortSite {
  readonly file: string;
  readonly argument: string;
  readonly local: readonly string[];
  readonly unsupported?: string;
}

export async function sourceExpression<F>({ file, argument, local, unsupported }: SortSite): Promise<F> {
  if (unsupported !== undefined) throw new Error(`${file}: ${unsupported}, so a test cannot rebuild the comparator`);
  if (local.length > 0) {
    throw new Error(
      `${file}: the sort call uses ${local.join(', ')}, declared anywhere but module scope, which a test cannot rebuild from the module`,
    );
  }
  const text = readFileSync(resolve(ROOT, file), 'utf8');
  const sf = ts.createSourceFile(file, `${text}\n;const ${SITE} = (${argument});\n`, ts.ScriptTarget.Latest, true);
  // SAFETY: the source text ends in the `const __site = (...)` statement written on the line above.
  const site = sf.statements[sf.statements.length - 1] as ts.VariableStatement;
  const closure = closureOf(sf, site);
  const refused = refusalIn(sf, closure, site.declarationList.declarations[0]!);
  if (refused !== undefined) {
    const line = sf.getLineAndCharacterOfPosition(refused.at.getStart(sf)).line + 1;
    throw new Error(
      `${file}:${line}: ${refused.why}, a form the helper does not accept, so the value the sort call sees is not known`,
    );
  }
  const imports = [...closure.bindings].flatMap((binding) => {
    const found = importOf(binding);
    return found === undefined ? [] : [{ name: binding.name, found }];
  });
  const values = await Promise.all(imports.map(({ found }) => importedValue(file, found)));
  const body = [...closure.statements]
    .sort((a, b) => a.pos - b.pos)
    .map((node) => node.getText(sf).replace(/^export\s+(?:default\s+)?/, ''));
  const js = ts.transpileModule(body.join('\n'), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  // SAFETY: the compiled text declares `__site` as the expression the sort call passes in the src file named above.
  return new Function(...imports.map(({ name }) => name), `${js}\nreturn ${SITE};`)(...values) as F;
}
