import ts from 'typescript';
import { filesUnder, isSourceFile, lineOf, parseTs, printWhenRun, visit } from './lib.mjs';

const SORTS = new Set(['sort', 'toSorted']);
const COMPARATOR_CHARS = 100;

const isFunctionValue = (node) => node && (ts.isArrowFunction(node) || ts.isFunctionExpression(node));

function nameOfFunction(node) {
  if (ts.isFunctionDeclaration(node) && node.name) return node.name.text;
  if (ts.isMethodDeclaration(node) && ts.isIdentifier(node.name)) return node.name.text;
  const holder = node.parent;
  if (!isFunctionValue(node) || !holder) return undefined;
  const holdsName = ts.isVariableDeclaration(holder) || ts.isPropertyAssignment(holder);
  return holdsName && ts.isIdentifier(holder.name) ? holder.name.text : undefined;
}

function scopeOf(node) {
  const names = [];
  for (let up = node.parent; up; up = up.parent) {
    const name = nameOfFunction(up);
    if (name) names.unshift(name);
  }
  return names.length === 0 ? '<module>' : names.join('>');
}

export function sortsIn(file) {
  const sf = parseTs(file);
  const perScope = new Map();
  const found = [];
  visit(sf, (node) => {
    if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return;
    if (!SORTS.has(node.expression.name.text)) return;
    const scope = scopeOf(node);
    const n = (perScope.get(scope) ?? 0) + 1;
    perScope.set(scope, n);
    const arg = node.arguments[0];
    const comparator = arg
      ? arg.getText(sf).split(/\s+/).join(' ').slice(0, COMPARATOR_CHARS)
      : '(default string order)';
    found.push({
      key: `sort:${file}:${scope}#${n}`,
      source: 'sort',
      where: `${file}:${lineOf(sf, node)}`,
      text: `${node.expression.name.text}(${comparator})`,
      file,
      argument: arg?.getText(sf),
    });
  });
  return found;
}

export function list() {
  return filesUnder('src', isSourceFile).flatMap(sortsIn);
}

await printWhenRun(import.meta.url, list);
