import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';

interface Declaration {
  readonly names: readonly string[];
  readonly node: ts.Statement;
}

function declarationsOf(sf: ts.SourceFile): Declaration[] {
  return sf.statements.flatMap<Declaration>((node) => {
    if (ts.isFunctionDeclaration(node) && node.name) return [{ names: [node.name.text], node }];
    if (!ts.isVariableStatement(node)) return [];
    const names = node.declarationList.declarations.flatMap((d) => (ts.isIdentifier(d.name) ? [d.name.text] : []));
    return [{ names, node }];
  });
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

function closureOf(declarations: readonly Declaration[], name: string): Set<string> {
  const wanted = new Set([name]);
  for (let grew = true; grew;) {
    grew = false;
    for (const { names, node } of declarations) {
      if (!names.some((n) => wanted.has(n))) continue;
      for (const used of usedNames(node)) {
        const owner = declarations.find((d) => d.names.includes(used));
        if (owner && !wanted.has(used)) {
          owner.names.forEach((n) => wanted.add(n));
          grew = true;
        }
      }
    }
  }
  return wanted;
}

export function sourceFunction<F>(file: string, name: string): F {
  const text = readFileSync(join(import.meta.dirname, '..', '..', file), 'utf8');
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const declarations = declarationsOf(sf);
  const wanted = closureOf(declarations, name);
  const source = declarations
    .filter(({ names }) => names.some((n) => wanted.has(n)))
    .map(({ node }) => node.getText(sf).replace(/^export\s+/, ''))
    .join('\n');
  const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  // SAFETY: the compiled text declares `name` from the src file named above.
  return new Function(`${js}\nreturn ${name};`)() as F;
}
