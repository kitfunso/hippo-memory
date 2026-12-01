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

const PATTERN_PARTS = new Set([
  ts.SyntaxKind.ArrayLiteralExpression,
  ts.SyntaxKind.ObjectLiteralExpression,
  ts.SyntaxKind.SpreadElement,
  ts.SyntaxKind.SpreadAssignment,
  ts.SyntaxKind.ShorthandPropertyAssignment,
  ts.SyntaxKind.PropertyAssignment,
  ts.SyntaxKind.ParenthesizedExpression,
]);
const STEPS = new Set([ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken]);

const isAssignment = (kind: ts.SyntaxKind): boolean =>
  kind >= ts.SyntaxKind.FirstAssignment && kind <= ts.SyntaxKind.LastAssignment;

function isWritten(identifier: ts.Identifier): boolean {
  let target: ts.Node = identifier;
  for (let up = identifier.parent; up !== undefined; target = up, up = up.parent) {
    if (ts.isBinaryExpression(up) && isAssignment(up.operatorToken.kind)) return up.left === target;
    if (ts.isPrefixUnaryExpression(up) || ts.isPostfixUnaryExpression(up)) return STEPS.has(up.operator);
    if (ts.isForOfStatement(up) || ts.isForInStatement(up)) return up.initializer === target;
    if (!PATTERN_PARTS.has(up.kind)) return false;
    if (ts.isPropertyAssignment(up) && up.initializer !== target) return false;
    if (ts.isShorthandPropertyAssignment(up) && up.name !== target) return false;
  }
  return false;
}

const namesIn = (name: ts.BindingName): ts.Identifier[] =>
  ts.isIdentifier(name) ? [name] : name.elements.flatMap((e) => (ts.isBindingElement(e) ? namesIn(e.name) : []));

function writesOf(sf: ts.SourceFile): Map<ts.Symbol, ts.Node[]> {
  const writes = new Map<ts.Symbol, ts.Node[]>();
  const add = (name: ts.Node | undefined): void => {
    if (name === undefined || !ts.isIdentifier(name)) return;
    const binding: ts.Symbol | undefined = bindingOf(name);
    if (binding !== undefined) writes.set(binding, [...(writes.get(binding) ?? []), name]);
  };
  const walk = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && node.initializer) namesIn(node.name).forEach(add);
    if ((ts.isFunctionDeclaration(node) && node.body) || ts.isClassDeclaration(node)) add(node.name);
    if (ts.isIdentifier(node) && isWritten(node)) add(node);
    ts.forEachChild(node, walk);
  };
  walk(sf);
  return writes;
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
    const binding: ts.Symbol | undefined = ts.isIdentifier(n) ? bindingOf(n) : undefined;
    if (binding !== undefined && modules.has(binding)) used.add(binding);
    ts.forEachChild(n, walk);
  };
  walk(node);
  return used;
}

interface Closure {
  readonly bindings: ReadonlySet<ts.Symbol>;
  readonly statements: ReadonlySet<ts.Statement>;
}

function closureOf(sf: ts.SourceFile, site: ts.Statement, writes: ReadonlyMap<ts.Symbol, ts.Node[]>): Closure {
  const modules: ReadonlySet<ts.Symbol> = moduleBindings(sf);
  const bindings = new Set<ts.Symbol>();
  const statements = new Set<ts.Statement>();
  const queue: ts.Node[] = [site];
  while (queue.length > 0) {
    for (const binding of usedBindings(queue.pop()!, modules)) {
      if (bindings.has(binding)) continue;
      bindings.add(binding);
      for (const owner of [...(binding.declarations ?? []), ...(writes.get(binding) ?? [])]) {
        const statement = statementOf(sf, owner);
        if (statement === undefined || statement === site || ts.isImportDeclaration(statement)) continue;
        if (!statements.has(statement)) queue.push(statement);
        statements.add(statement);
      }
    }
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
      `${file}: the sort call uses ${local.join(', ')}, declared in an enclosing function, which a test cannot rebuild from the module`,
    );
  }
  const text = readFileSync(resolve(ROOT, file), 'utf8');
  const sf = ts.createSourceFile(file, `${text}\n;const ${SITE} = (${argument});\n`, ts.ScriptTarget.Latest, true);
  const site = sf.statements[sf.statements.length - 1]!;
  const writes = writesOf(sf);
  const { bindings, statements } = closureOf(sf, site, writes);
  const rewritten = [...bindings].filter((binding) => (writes.get(binding)?.length ?? 0) > 1);
  if (rewritten.length > 0) {
    const names = rewritten.map((binding) => binding.name).join(', ');
    throw new Error(`${file}: ${names} is written more than once, so the value the sort call sees is not known`);
  }
  const imports = [...bindings].flatMap((binding) => {
    const found = importOf(binding);
    return found === undefined ? [] : [{ name: binding.name, found }];
  });
  const values = await Promise.all(imports.map(({ found }) => importedValue(file, found)));
  const body = [...statements]
    .sort((a, b) => a.pos - b.pos)
    .map((node) => node.getText(sf).replace(/^export\s+(?:default\s+)?/, ''));
  const js = ts.transpileModule([...body, site.getText(sf)].join('\n'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  // SAFETY: the compiled text declares `__site` as the expression the sort call passes in the src file named above.
  return new Function(...imports.map(({ name }) => name), `${js}\nreturn ${SITE};`)(...values) as F;
}
