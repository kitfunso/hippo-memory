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

export function scopeNames(node) {
  const names = [];
  for (let up = node.parent; up; up = up.parent) {
    const name = nameOfFunction(up);
    if (name) names.unshift(name);
  }
  return names;
}

function scopeOf(node) {
  const names = scopeNames(node);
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

const bindsThis = (node) => (ts.isFunctionLike(node) && !ts.isArrowFunction(node)) || ts.isClassLike(node);

function freeNames(argument) {
  const used = new Set();
  const bound = new Set();
  const walk = (node, ownThis) => {
    if (ts.isTypeNode(node)) return;
    if (ts.isFunctionLike(node)) {
      for (const parameter of node.parameters) bindingNames(parameter.name, bound);
      if (ts.isFunctionExpression(node) && node.name) bound.add(node.name.text);
    }
    if (ts.isVariableDeclaration(node)) bindingNames(node.name, bound);
    if (ts.isIdentifier(node) && !isPropertyName(node)) used.add(node.text);
    if (node.kind === ts.SyntaxKind.ThisKeyword && !ownThis) used.add('this');
    ts.forEachChild(node, (child) => walk(child, ownThis || bindsThis(node)));
  };
  walk(argument, false);
  return [...used].filter((name) => !bound.has(name));
}

function localNames(call, argument) {
  if (!argument) return [];
  const declared = new Set();
  for (let up = call.parent; up && !ts.isSourceFile(up); up = up.parent) {
    for (const name of declaredIn(up)) declared.add(name);
  }
  return freeNames(argument)
    .filter((name) => declared.has(name) || name === 'this')
    .sort();
}

function unwrapped(node) {
  let inner = node;
  while (ts.isParenthesizedExpression(inner) || ts.isAsExpression(inner) || ts.isNonNullExpression(inner)) {
    inner = inner.expression;
  }
  return inner;
}

function memberName(node) {
  const inner = unwrapped(node);
  if (ts.isPropertyAccessExpression(inner)) return inner.name.text;
  const computed = ts.isElementAccessExpression(inner) && ts.isStringLiteralLike(inner.argumentExpression);
  return computed ? inner.argumentExpression.text : undefined;
}

const sortMember = (node) => (SORTS.has(memberName(node)) ? memberName(node) : undefined);

function boundSort(node) {
  const inner = unwrapped(node);
  if (!ts.isCallExpression(inner) || memberName(inner.expression) !== 'bind') {
    const method = sortMember(inner);
    return method ? { method } : undefined;
  }
  const method = sortMember(unwrapped(inner.expression).expression);
  return method ? { method, bound: inner.arguments[1], at: inner } : undefined;
}

function bindsName(name, text) {
  if (ts.isIdentifier(name)) return name.text === text;
  return name.elements.some((element) => ts.isBindingElement(element) && bindsName(element.name, text));
}

function declarationIn(scope, text) {
  const parameter = ts.isFunctionLike(scope) ? scope.parameters.find((p) => bindsName(p.name, text)) : undefined;
  if (parameter) return parameter;
  let found;
  const walk = (node) => {
    if (found) return;
    const named = ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) ? node.name : undefined;
    if ((ts.isVariableDeclaration(node) && bindsName(node.name, text)) || named?.text === text) found = node;
    else if (!ts.isFunctionLike(node)) ts.forEachChild(node, walk);
  };
  ts.forEachChild(ts.isFunctionLike(scope) && scope.body ? scope.body : scope, walk);
  return found;
}

function declarationOf(identifier) {
  for (let up = identifier.parent; up; up = up.parent) {
    if (!ts.isFunctionLike(up) && !ts.isSourceFile(up)) continue;
    const found = declarationIn(up, identifier.text);
    if (found) return found;
  }
  return undefined;
}

function sortAliases(sf) {
  const aliases = new Map();
  visit(sf, (node) => {
    if (!ts.isVariableDeclaration(node) || !ts.isIdentifier(node.name) || !node.initializer) return;
    const sort = boundSort(node.initializer);
    if (sort) aliases.set(node, sort);
  });
  return aliases;
}

function calledSort(callee, aliases) {
  const direct = boundSort(callee);
  if (direct || !ts.isIdentifier(callee)) return direct;
  return aliases.get(declarationOf(callee));
}

function sortCall(node, aliases) {
  if (!ts.isCallExpression(node)) return undefined;
  const callee = unwrapped(node.expression);
  const direct = calledSort(callee, aliases);
  if (direct?.bound) return { method: direct.method, arg: direct.bound, at: direct.at };
  if (direct) return { method: direct.method, arg: node.arguments[0] };
  const via = memberName(callee);
  const method = via === 'call' || via === 'apply' ? sortMember(callee.expression) : undefined;
  if (!method) return undefined;
  const rest = node.arguments[1];
  if (via === 'call' || !rest || !ts.isArrayLiteralExpression(rest)) return { method, arg: rest };
  return { method, arg: rest.elements[0] };
}

export function sortsIn(file) {
  return sortsInSource(parseTs(file), file);
}

export function sortsInSource(sf, file) {
  const perScope = new Map();
  const found = [];
  const aliases = sortAliases(sf);
  visit(sf, (node) => {
    const call = sortCall(node, aliases);
    if (!call) return;
    const scope = scopeOf(node);
    const n = (perScope.get(scope) ?? 0) + 1;
    perScope.set(scope, n);
    const arg = call.arg;
    const comparator = arg
      ? arg.getText(sf).split(/\s+/).join(' ').slice(0, COMPARATOR_CHARS)
      : '(default string order)';
    found.push({
      key: `sort:${file}:${scope}#${n}`,
      source: 'sort',
      where: `${file}:${lineOf(sf, node)}`,
      text: `${call.method}(${comparator})`,
      file,
      argument: arg?.getText(sf),
      local: localNames(call.at ?? node, arg),
    });
  });
  return found;
}

export function list() {
  return filesUnder('src', isSourceFile).flatMap(sortsIn);
}

await printWhenRun(import.meta.url, list);
