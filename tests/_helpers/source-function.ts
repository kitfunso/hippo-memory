import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import ts from 'typescript';

const ROOT = join(import.meta.dirname, '..', '..');

interface Declaration {
  readonly names: readonly string[];
  readonly node: ts.Statement;
}

interface Import {
  readonly spec: string;
  readonly imported: string;
}

function assignedName(node: ts.Statement): string | undefined {
  if (!ts.isExpressionStatement(node) || !ts.isBinaryExpression(node.expression)) return undefined;
  const { left, operatorToken } = node.expression;
  return operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(left) ? left.text : undefined;
}

function declarationsOf(sf: ts.SourceFile): Declaration[] {
  return sf.statements.flatMap<Declaration>((node) => {
    const named = ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) ? node.name?.text : assignedName(node);
    if (named !== undefined) return [{ names: [named], node }];
    if (!ts.isVariableStatement(node)) return [];
    const names = node.declarationList.declarations.flatMap((d) => (ts.isIdentifier(d.name) ? [d.name.text] : []));
    return [{ names, node }];
  });
}

function importsOf(sf: ts.SourceFile): Map<string, Import> {
  const found = new Map<string, Import>();
  for (const node of sf.statements) {
    if (!ts.isImportDeclaration(node) || !node.importClause || node.importClause.isTypeOnly) continue;
    if (!ts.isStringLiteral(node.moduleSpecifier)) continue;
    const spec = node.moduleSpecifier.text;
    if (node.importClause.name) found.set(node.importClause.name.text, { spec, imported: 'default' });
    const bindings = node.importClause.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings)) found.set(bindings.name.text, { spec, imported: '*' });
    if (bindings && ts.isNamedImports(bindings)) {
      for (const el of bindings.elements) {
        if (!el.isTypeOnly) found.set(el.name.text, { spec, imported: (el.propertyName ?? el.name).text });
      }
    }
  }
  return found;
}

function usedNames(node: ts.Node): Set<string> {
  const used = new Set<string>();
  const walk = (n: ts.Node): void => {
    if (ts.isIdentifier(n)) used.add(n.text);
    ts.forEachChild(n, walk);
  };
  walk(node);
  return used;
}

function closureOf(declarations: readonly Declaration[], seeds: ReadonlySet<string>): Set<string> {
  const wanted = new Set<string>();
  const queue = [...seeds];
  while (queue.length > 0) {
    const name = queue.pop()!;
    const owners = declarations.filter((d) => d.names.includes(name));
    if (owners.length === 0 || wanted.has(name)) continue;
    for (const owner of owners) {
      owner.names.forEach((n) => wanted.add(n));
      queue.push(...usedNames(owner.node));
    }
  }
  return wanted;
}

const ASSIGNS = new Set([
  ts.SyntaxKind.EqualsToken,
  ts.SyntaxKind.BarBarEqualsToken,
  ts.SyntaxKind.AmpersandAmpersandEqualsToken,
  ts.SyntaxKind.QuestionQuestionEqualsToken,
]);

function declaresInside(scope: ts.SignatureDeclaration, name: string): boolean {
  let found = scope.parameters.some((p) => ts.isIdentifier(p.name) && p.name.text === name);
  const walk = (n: ts.Node): void => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === name) found = true;
    if (!found && !ts.isFunctionLike(n)) ts.forEachChild(n, walk);
  };
  const body = 'body' in scope ? scope.body : undefined;
  if (body) ts.forEachChild(body, walk);
  return found;
}

function shadowed(node: ts.Node, name: string): boolean {
  for (let up = node.parent; up && !ts.isSourceFile(up); up = up.parent) {
    if (ts.isFunctionLike(up) && declaresInside(up, name)) return true;
  }
  return false;
}

function writesTo(sf: ts.SourceFile, name: string): number {
  let writes = 0;
  const walk = (node: ts.Node): void => {
    const top = node.parent === sf || node.parent?.parent?.parent === sf;
    if (ts.isVariableDeclaration(node) && top && ts.isIdentifier(node.name) && node.name.text === name) {
      writes += node.initializer ? 1 : 0;
    }
    if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) && top && node.name?.text === name) writes += 1;
    const target = ts.isBinaryExpression(node) && ASSIGNS.has(node.operatorToken.kind) ? node.left : undefined;
    if (target && ts.isIdentifier(target) && target.text === name && !shadowed(node, name)) writes += 1;
    ts.forEachChild(node, walk);
  };
  walk(sf);
  return writes;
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
}

export async function sourceExpression<F>({ file, argument: expression, local }: SortSite): Promise<F> {
  if (local.length > 0) {
    throw new Error(
      `${file}: the sort call uses ${local.join(', ')}, declared in an enclosing function, which a test cannot rebuild from the module`,
    );
  }
  const text = readFileSync(resolve(ROOT, file), 'utf8');
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const asked = ts.createSourceFile('expression.ts', `const site = (${expression});`, ts.ScriptTarget.Latest, true);
  const declarations = declarationsOf(sf);
  const wanted = closureOf(declarations, usedNames(asked));
  const rewritten = [...wanted].filter((name) => writesTo(sf, name) > 1);
  if (rewritten.length > 0) {
    throw new Error(
      `${file}: ${rewritten.join(', ')} is written more than once at module level, so the value the sort call sees is not known`,
    );
  }
  const included = declarations.filter(({ names }) => names.some((n) => wanted.has(n)));
  const used = new Set([...usedNames(asked), ...included.flatMap(({ node }) => [...usedNames(node)])]);
  const imports = [...importsOf(sf)].filter(([name]) => used.has(name) && !wanted.has(name));
  const values = await Promise.all(imports.map(([, binding]) => importedValue(file, binding)));
  const body = included.map(({ node }) => node.getText(sf).replace(/^export\s+(?:default\s+)?/, ''));
  const source = [...body, `const __site = (${expression});`].join('\n');
  const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  // SAFETY: the compiled text declares `__site` as the expression the sort call passes in the src file named above.
  return new Function(...imports.map(([name]) => name), `${js}\nreturn __site;`)(...values) as F;
}
