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

function bindingNames(name, into) {
  if (ts.isIdentifier(name)) into.add(name.text);
  else for (const element of name.elements) if (ts.isBindingElement(element)) bindingNames(element.name, into);
}

function declaredIn(scope) {
  const names = new Set();
  if (ts.isFunctionLike(scope)) {
    for (const parameter of scope.parameters) bindingNames(parameter.name, names);
    if (ts.isFunctionExpression(scope) && scope.name) names.add(scope.name.text);
  }
  const walk = (node) => {
    if (ts.isVariableDeclaration(node)) bindingNames(node.name, names);
    if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) && node.name) names.add(node.name.text);
    if (!ts.isFunctionLike(node)) ts.forEachChild(node, walk);
  };
  ts.forEachChild(scope, walk);
  return names;
}

const isPropertyName = (node) => {
  const holder = node.parent;
  const named = ts.isPropertyAccessExpression(holder) || ts.isPropertyAssignment(holder);
  return (named || ts.isMethodDeclaration(holder) || ts.isPropertyDeclaration(holder)) && holder.name === node;
};

function freeNames(argument) {
  const used = new Set();
  const bound = new Set();
  const walk = (node) => {
    if (ts.isTypeNode(node)) return;
    if (ts.isFunctionLike(node)) {
      for (const parameter of node.parameters) bindingNames(parameter.name, bound);
      if (ts.isFunctionExpression(node) && node.name) bound.add(node.name.text);
    }
    if (ts.isVariableDeclaration(node)) bindingNames(node.name, bound);
    if (ts.isIdentifier(node) && !isPropertyName(node)) used.add(node.text);
    ts.forEachChild(node, walk);
  };
  walk(argument);
  return [...used].filter((name) => !bound.has(name));
}

function localNames(call, argument) {
  if (!argument) return [];
  const declared = new Set();
  for (let up = call.parent; up && !ts.isSourceFile(up); up = up.parent) {
    for (const name of declaredIn(up)) declared.add(name);
  }
  return freeNames(argument)
    .filter((name) => declared.has(name))
    .sort();
}

export function sortsIn(file) {
  return sortsInSource(parseTs(file), file);
}

export function sortsInSource(sf, file) {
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
      local: localNames(node, arg),
    });
  });
  return found;
}

export function list() {
  return filesUnder('src', isSourceFile).flatMap(sortsIn);
}

await printWhenRun(import.meta.url, list);
