import ts from 'typescript';
import { bindingOf, filesUnder, isSourceFile, lineOf, moduleBindings, parseTs, printWhenRun, visit } from './lib.mjs';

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

const isPropertyName = (node) => {
  const holder = node.parent;
  const named = ts.isPropertyAccessExpression(holder) || ts.isPropertyAssignment(holder);
  return (named || ts.isMethodDeclaration(holder) || ts.isPropertyDeclaration(holder)) && holder.name === node;
};

const bindsThis = (node) => (ts.isFunctionLike(node) && !ts.isArrowFunction(node)) || ts.isClassLike(node);

function declaredOutside(identifier, argument, modules) {
  const binding = bindingOf(identifier);
  if (binding === undefined || modules.has(binding)) return false;
  return !(binding.declarations ?? []).every((d) => d.pos >= argument.pos && d.end <= argument.end);
}

function localNames(argument) {
  if (!argument) return [];
  const modules = moduleBindings(argument.getSourceFile());
  const used = new Set();
  const walk = (node, ownThis) => {
    if (ts.isTypeNode(node)) return;
    if (ts.isIdentifier(node) && !isPropertyName(node) && declaredOutside(node, argument, modules)) used.add(node.text);
    if (node.kind === ts.SyntaxKind.ThisKeyword && !ownThis) used.add('this');
    ts.forEachChild(node, (child) => walk(child, ownThis || bindsThis(node)));
  };
  walk(argument, false);
  return [...used].sort();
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

const NOTHING = { items: [] };

const isConst = (declaration) => (ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const) !== 0;

function constTuple(identifier, seen) {
  const declaration = bindingOf(identifier)?.valueDeclaration;
  if (!declaration || !ts.isVariableDeclaration(declaration) || !isConst(declaration)) return undefined;
  const value = declaration.initializer;
  const tuple = value && ts.isAsExpression(value) && ts.isConstTypeReference(value.type);
  return tuple && !seen.has(declaration) ? spreadItems(value.expression, new Set([...seen, declaration])) : undefined;
}

function spreadItems(node, seen = new Set()) {
  const inner = unwrapped(node);
  if (ts.isArrayLiteralExpression(inner)) return argumentList(inner.elements, seen);
  return ts.isIdentifier(inner) ? constTuple(inner, seen) : undefined;
}

function argumentList(nodes, seen = new Set()) {
  const items = [];
  for (const node of nodes) {
    if (!ts.isSpreadElement(node)) {
      items.push(node);
      continue;
    }
    const spread = spreadItems(node.expression, seen);
    if (spread === undefined) return { items, open: node };
    items.push(...spread.items);
    if (spread.open) return { items, open: spread.open };
  }
  return { items };
}

const dropThis = (list) => (list.items.length > 0 ? { items: list.items.slice(1), open: list.open } : list);

function appliedArguments(args) {
  const list = dropThis(argumentList(args));
  if (list.items.length === 0) return list;
  return spreadItems(list.items[0]) ?? { items: [], open: list.items[0] };
}

function firstOf(bound, called) {
  if (bound.items.length > 0) return { arg: bound.items[0] };
  if (bound.open) return { open: bound.open };
  if (called.items.length > 0) return { arg: called.items[0] };
  return called.open ? { open: called.open } : {};
}

function boundSort(node) {
  const inner = unwrapped(node);
  if (!ts.isCallExpression(inner) || memberName(inner.expression) !== 'bind') {
    const method = sortMember(inner);
    return method ? { method, bound: NOTHING } : undefined;
  }
  const method = sortMember(unwrapped(inner.expression).expression);
  return method ? { method, bound: dropThis(argumentList(inner.arguments)) } : undefined;
}

function sortAliases(sf) {
  const aliases = new Map();
  visit(sf, (node) => {
    if (!ts.isVariableDeclaration(node) || !ts.isIdentifier(node.name) || !node.initializer) return;
    const sort = boundSort(node.initializer);
    if (sort) aliases.set(node.name.text, [...(aliases.get(node.name.text) ?? []), { name: node.name, sort }]);
  });
  return aliases;
}

function calledSort(callee, aliases) {
  const direct = boundSort(callee);
  if (direct || !ts.isIdentifier(callee)) return direct;
  const named = aliases.get(callee.text);
  if (named === undefined) return undefined;
  const binding = bindingOf(callee);
  return named.find(({ name }) => bindingOf(name) === binding)?.sort;
}

function sortCall(node, aliases) {
  if (!ts.isCallExpression(node)) return undefined;
  const callee = unwrapped(node.expression);
  const sort = calledSort(callee, aliases);
  if (sort) return { method: sort.method, ...firstOf(sort.bound, argumentList(node.arguments)) };
  const via = memberName(callee);
  const method = via === 'call' || via === 'apply' ? sortMember(callee.expression) : undefined;
  if (!method) return undefined;
  const list = via === 'call' ? dropThis(argumentList(node.arguments)) : appliedArguments(node.arguments);
  return { method, ...firstOf(list, NOTHING) };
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
    const { arg, open } = call;
    const shown = open ?? arg;
    const comparator = shown
      ? shown.getText(sf).split(/\s+/).join(' ').slice(0, COMPARATOR_CHARS)
      : '(default string order)';
    found.push({
      key: `sort:${file}:${scope}#${n}`,
      source: 'sort',
      where: `${file}:${lineOf(sf, node)}`,
      text: `${call.method}(${comparator})`,
      file,
      argument: arg?.getText(sf),
      local: localNames(arg),
      unsupported: open
        ? `the comparator comes from ${open.getText(sf)}, a spread whose items are not known`
        : undefined,
    });
  });
  return found;
}

export function list() {
  return filesUnder('src', isSourceFile).flatMap(sortsIn);
}

await printWhenRun(import.meta.url, list);
